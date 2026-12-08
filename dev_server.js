// dev_server.js - Companion Server using built-in Node.js modules
// Zero external dependencies. Provides static file serving, local C++ compilation/execution, and VS Code integration.

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { execFile, execFileSync, spawn } = require("child_process");

const rawPort = process.env.QUING_PORT;
const parsedPort = rawPort !== undefined ? Number.parseInt(rawPort, 10) : 8000;
const PORT = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 8000;
let boundPort = PORT;

const rawHost = (process.env.QUING_HOST || "127.0.0.1").trim();
const ALLOWED_BIND_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
if (!ALLOWED_BIND_HOSTS.has(rawHost.toLowerCase())) {
  console.error(`[Security Error] Refusing non-loopback bind host "${rawHost}". Companion server must bind to loopback only.`);
  process.exit(1);
}
const HOST = rawHost;

const WORKSPACE_DIR = __dirname;
const APP_VERSION = process.env.QUING_VERSION || (
  fs.existsSync(path.join(WORKSPACE_DIR, "VERSION"))
    ? fs.readFileSync(path.join(WORKSPACE_DIR, "VERSION"), "utf8").trim()
    : "dev"
);

const envToken = (process.env.QUING_API_TOKEN || "").trim();
const API_TOKEN = /^[A-Za-z0-9_-]{32,128}$/.test(envToken)
  ? envToken
  : crypto.randomBytes(32).toString("hex");

const MAX_PAYLOAD_SIZE = 512 * 1024; // 512 KB
const MAX_OUTPUT_BUFFER = 512 * 1024; // 512 KB
const MAX_CONCURRENT_RUNS = 4;
let activeCompileRuns = 0;

function validateCppSourceForCompile(code) {
  // Collapse backslash-newline continuations so split preprocessor lines cannot bypass inspection
  const unfolded = String(code || "").replace(/\\\r?\n/g, " ");
  if (/(?:^|\n)\s*#\s*(?:embed|include_next|import)\b/i.test(unfolded)) {
    return "Blocked unsafe preprocessor directive (#embed, #include_next, or #import is not permitted).";
  }
  if (/\.incbin\b/i.test(unfolded)) {
    return "Blocked unsafe inline assembly directive (.incbin is not permitted).";
  }
  const includeRegex = /(?:^|\n)\s*#\s*include\b([^\n]*)/g;
  let match;
  while ((match = includeRegex.exec(unfolded)) !== null) {
    const arg = match[1].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/, "").trim();
    if (!/^<[A-Za-z0-9_+.-]+>$/.test(arg)) {
      return `Blocked unsafe #include directive: "${arg || "(empty)"}". Only standard <header> includes without path separators or quotes are permitted.`;
    }
  }
  return null;
}

function sanitizeCompilerDiagnostics(text, srcPath, tempDir) {
  let out = String(text || "");
  if (srcPath) out = out.split(srcPath).join("main.cpp");
  if (tempDir) out = out.split(tempDir).join(".");
  if (out.length > MAX_OUTPUT_BUFFER) {
    out = out.slice(0, MAX_OUTPUT_BUFFER) + "\n[Diagnostics truncated: maximum 512KB buffer reached]";
  }
  return out.trim();
}

function terminateProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === "win32") {
    try {
      execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { shell: false, windowsHide: true }, () => {});
    } catch (_) {}
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (_) {}
  }
  try { child.kill("SIGKILL"); } catch (_) {}
}

function normalizeFsPath(p) {
  return process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
}

function isPathInsideBase(candidatePath, basePath) {
  const normCandidate = normalizeFsPath(candidatePath);
  const normBase = normalizeFsPath(basePath);
  return normCandidate === normBase || normCandidate.startsWith(normBase + path.sep);
}

function getTrustedWorkspaceRoot() {
  const configured = (process.env.QUING_WORKSPACE_ROOT || "").trim();
  const rootCandidate = configured ? path.resolve(configured) : path.join(os.homedir(), "cpp_projects");
  fs.mkdirSync(rootCandidate, { recursive: true });
  const stat = fs.lstatSync(rootCandidate);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Trusted workspace root cannot be a symbolic link.");
  }
  const realRoot = fs.realpathSync(rootCandidate);
  if (normalizeFsPath(realRoot) !== normalizeFsPath(rootCandidate)) {
    throw new Error("Trusted workspace root cannot traverse symbolic links or junctions.");
  }
  return realRoot;
}

const TRUSTED_WORKSPACE_ROOT = getTrustedWorkspaceRoot();

function resolveSafeWorkspaceTarget(requestedRoot, rawFileName) {
  if (typeof rawFileName !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.(?:cpp|h|hpp)$/.test(rawFileName)) {
    return { status: 400, error: "Invalid filename: only safe .cpp, .h, or .hpp filenames are permitted." };
  }

  let resolvedDir;
  if (!requestedRoot) {
    resolvedDir = TRUSTED_WORKSPACE_ROOT;
  } else {
    if (typeof requestedRoot !== "string" || /[\x00-\x1f"'`;|&$<>?*]/.test(requestedRoot)) {
      return { status: 400, error: "Invalid workspace path: disallowed characters." };
    }
    resolvedDir = path.isAbsolute(requestedRoot)
      ? path.resolve(requestedRoot)
      : path.resolve(TRUSTED_WORKSPACE_ROOT, requestedRoot);

    if (!isPathInsideBase(resolvedDir, TRUSTED_WORKSPACE_ROOT)) {
      return {
        status: 403,
        error: "Forbidden: Workspace path must reside inside the authorized projects root (set QUING_WORKSPACE_ROOT to change it)."
      };
    }
  }

  const relativeDir = path.relative(TRUSTED_WORKSPACE_ROOT, resolvedDir);
  const segments = relativeDir ? relativeDir.split(path.sep).filter(Boolean) : [];
  let cursor = TRUSTED_WORKSPACE_ROOT;
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      return { status: 400, error: "Invalid workspace path segment." };
    }
    cursor = path.join(cursor, seg);
    if (fs.existsSync(cursor)) {
      const st = fs.lstatSync(cursor);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { status: 403, error: "Forbidden: Symbolic links and non-directory workspace segments are not allowed." };
      }
      const realCursor = fs.realpathSync(cursor);
      if (!isPathInsideBase(realCursor, TRUSTED_WORKSPACE_ROOT) || normalizeFsPath(realCursor) !== normalizeFsPath(cursor)) {
        return { status: 403, error: "Forbidden: Workspace directory resolves outside the authorized root." };
      }
    }
  }

  fs.mkdirSync(resolvedDir, { recursive: true });
  const realDir = fs.realpathSync(resolvedDir);
  if (!isPathInsideBase(realDir, TRUSTED_WORKSPACE_ROOT)) {
    return { status: 403, error: "Forbidden: Resolved workspace directory is outside the authorized root." };
  }

  const targetPath = path.join(realDir, rawFileName);
  return { status: 200, targetPath, realDir, fileName: rawFileName };
}

function isLoopbackRemoteAddress(addr) {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

// Validate whether Host header points strictly to loopback on the active port
function isLoopbackHost(hostHeader) {
  if (!hostHeader || typeof hostHeader !== "string") return false;
  const trimmed = hostHeader.trim().toLowerCase();
  const ipv6Match = trimmed.match(/^\[::1\](?::(\d{1,5}))?$/);
  if (ipv6Match) {
    const portPart = ipv6Match[1];
    return portPart ? Number(portPart) === boundPort : boundPort === 80;
  }
  const ipv4Match = trimmed.match(/^(localhost|127\.0\.0\.1)(?::(\d{1,5}))?$/);
  if (!ipv4Match) return false;
  const portPart = ipv4Match[2];
  return portPart ? Number(portPart) === boundPort : boundPort === 80;
}

// Validate whether Origin header matches the exact loopback port of this server
function isAllowedLoopbackOrigin(originHeader) {
  if (!originHeader || originHeader === "null") return false;
  try {
    const parsed = new URL(originHeader);
    const hostname = parsed.hostname.toLowerCase();
    const isLoopback = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
    if (!isLoopback || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
      return false;
    }
    const effectivePort = parsed.port || (parsed.protocol === "http:" ? "80" : "443");
    return effectivePort === String(boundPort);
  } catch (_) {
    return false;
  }
}

function isAuthorizedToken(req) {
  const provided = req.headers["x-quing-token"];
  if (typeof provided !== "string" || !provided) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(API_TOKEN, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function requireAuth(req, res) {
  if (!isAuthorizedToken(req)) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: false, error: "Unauthorized: Missing or invalid companion server token." }));
    return false;
  }
  return true;
}

let runtimeTokenFile = null;
function writeRuntimeTokenFile(port) {
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA) return;
  try {
    const dir = path.join(process.env.LOCALAPPDATA, "Quing", "C++ Core");
    fs.mkdirSync(dir, { recursive: true });
    if (fs.lstatSync(dir).isSymbolicLink()) return;
    runtimeTokenFile = path.join(dir, `runtime-${port}.json`);
    fs.writeFileSync(runtimeTokenFile, JSON.stringify({ port, token: API_TOKEN, pid: process.pid }), "utf8");
  } catch (_) {}
}

function cleanupRuntimeTokenFile() {
  if (!runtimeTokenFile) return;
  try {
    if (fs.existsSync(runtimeTokenFile)) fs.unlinkSync(runtimeTokenFile);
  } catch (_) {}
}

// Safely stream and parse JSON request body with size cap
function readJsonBody(req, res, callback) {
  let body = "";
  let receivedBytes = 0;
  let exceeded = false;

  req.on("data", chunk => {
    receivedBytes += chunk.length;
    if (receivedBytes > MAX_PAYLOAD_SIZE && !exceeded) {
      exceeded = true;
      res.writeHead(413, {
        "Content-Type": "application/json",
        "Connection": "close"
      });
      res.end(JSON.stringify({ success: false, error: "Payload exceeds 512KB limit." }));
      req.resume();
      return;
    }
    if (!exceeded) {
      body += chunk;
    }
  });

  req.on("end", () => {
    if (exceeded) return;
    try {
      const data = JSON.parse(body || "{}");
      callback(null, data);
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: false, error: "Malformed JSON payload: " + err.message }));
    }
  });
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".cpp": "text/x-c++src; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".ttc": "font/collection",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
};

const REAL_WORKSPACE_DIR = fs.realpathSync(WORKSPACE_DIR);
const ALLOWED_ROOT_ASSETS = new Set([
  "index.html",
  "style.css",
  "app.js",
  "lessons.js",
  "simulator.js"
]);

function isAllowedStaticRelativePath(relPosix) {
  if (!relPosix || relPosix.includes("\\") || relPosix.includes("\0")) return false;
  const parts = relPosix.split("/");
  if (parts.some(seg => !seg || seg === "." || seg === ".." || seg.startsWith("."))) {
    return false;
  }
  if (parts.length === 1) {
    return ALLOWED_ROOT_ASSETS.has(parts[0]);
  }
  if (parts[0] === "src") {
    return path.posix.extname(relPosix).toLowerCase() === ".js";
  }
  if (parts[0] === "fonts") {
    const ext = path.posix.extname(relPosix).toLowerCase();
    return ext === ".ttf" || ext === ".ttc" || ext === ".woff" || ext === ".woff2" || ext === ".otf";
  }
  return false;
}

function resolveSafeStaticFile(rawReqPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawReqPath);
  } catch (_) {
    return { status: 400, error: "Bad Request" };
  }
  if (decoded === "/") decoded = "/index.html";
  if (!decoded.startsWith("/") || decoded.includes("\\") || decoded.includes("\0")) {
    return { status: 403, error: "Forbidden" };
  }
  const relPosix = decoded.slice(1);
  if (!isAllowedStaticRelativePath(relPosix)) {
    return { status: 403, error: "Forbidden" };
  }

  const segments = relPosix.split("/");
  let cursor = REAL_WORKSPACE_DIR;
  for (let i = 0; i < segments.length; i++) {
    cursor = path.join(cursor, segments[i]);
    if (!fs.existsSync(cursor)) {
      return { status: 404, error: "Not Found" };
    }
    const st = fs.lstatSync(cursor);
    if (st.isSymbolicLink()) {
      return { status: 403, error: "Forbidden" };
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      return { status: 404, error: "Not Found" };
    }
    if (i === segments.length - 1 && !st.isFile()) {
      return { status: 403, error: "Forbidden" };
    }
  }

  const realTarget = fs.realpathSync(cursor);
  const expectedTarget = path.join(REAL_WORKSPACE_DIR, ...segments);
  if (!isPathInsideBase(realTarget, REAL_WORKSPACE_DIR) || normalizeFsPath(realTarget) !== normalizeFsPath(expectedTarget)) {
    return { status: 403, error: "Forbidden" };
  }

  return { status: 200, filePath: realTarget, relPosix };
}

function applySecurityHeaders(res, isHtml) {
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  if (isHtml) {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://rsms.me https://fonts.googleapis.com; font-src 'self' https://rsms.me https://fonts.gstatic.com data:; img-src 'self' https://cdn.thekzbn.name.ng data:; connect-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*; frame-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    );
  }
}

// Check if winget is available
function checkWinget(callback) {
  execFile("winget", ["--version"], { shell: false, timeout: 3000 }, (err, stdout) => {
    callback(!err && stdout && stdout.trim().length > 0);
  });
}

// Detect VS Code installation (resolve direct executable so shell is never needed)
function detectVsCode(callback) {
  if (process.platform === "win32") {
    const candidateExes = [
      path.join(process.env.LOCALAPPDATA || "", "Programs", "Microsoft VS Code", "Code.exe"),
      path.join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft VS Code", "Code.exe"),
      path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft VS Code", "Code.exe")
    ];

    for (const exe of candidateExes) {
      if (exe && fs.existsSync(exe)) {
        return callback({ installed: true, exePath: exe, version: "Installed (Local)" });
      }
    }

    execFile("where.exe", ["code"], { shell: false, timeout: 3000 }, (err, stdout) => {
      if (!err && stdout) {
        const lines = stdout.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        for (const loc of lines) {
          const maybeExe = path.resolve(path.dirname(loc), "..", "Code.exe");
          if (fs.existsSync(maybeExe)) {
            return callback({ installed: true, exePath: maybeExe, version: "Installed" });
          }
          if (loc.toLowerCase().endsWith(".exe") && fs.existsSync(loc)) {
            return callback({ installed: true, exePath: loc, version: "Installed" });
          }
        }
      }
      callback({ installed: false, exePath: null, version: null });
    });
    return;
  }

  execFile("code", ["--version"], { shell: false, timeout: 3000 }, (err, stdout) => {
    if (!err && stdout) {
      const line = stdout.trim().split("\n")[0];
      return callback({ installed: true, exePath: "code", version: line });
    }
    callback({ installed: false, exePath: null, version: null });
  });
}

const ALLOWED_SETUP_ACTIONS = new Set(["install-vscode", "install-llvm", "install-portable"]);
const PORTABLE_TOOLCHAIN = {
  url: "https://github.com/skeeto/w64devkit/releases/download/v1.23.0/w64devkit-1.23.0.zip",
  sha256: "5c7dce6762be3e0dba648a9317790444c0e2f1ef3e677315c115727d7a549539"
};

let activeSetupAction = null;

function acquireSetupLock(action) {
  if (activeSetupAction) return false;
  activeSetupAction = action;
  return true;
}

function releaseSetupLock(action) {
  if (!action || activeSetupAction === action) {
    activeSetupAction = null;
  }
}

function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

function verifyFileSha256(filePath, expectedHex) {
  return computeFileSha256(filePath).then(actualHex => {
    const actualBuf = Buffer.from(actualHex.toLowerCase(), "utf8");
    const expectedBuf = Buffer.from(String(expectedHex || "").toLowerCase(), "utf8");
    if (actualBuf.length !== expectedBuf.length || actualBuf.length !== 64) {
      return { ok: false, actual: actualHex };
    }
    return { ok: crypto.timingSafeEqual(actualBuf, expectedBuf), actual: actualHex };
  });
}

function validateArchiveEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { ok: false, reason: "Archive contains no entries." };
  }
  for (const rawEntry of entries) {
    const entry = String(rawEntry || "").replace(/\r/g, "");
    if (!entry) continue;
    if (
      entry.includes("\0") ||
      entry.startsWith("/") ||
      entry.startsWith("\\") ||
      /^[A-Za-z]:/.test(entry)
    ) {
      return { ok: false, reason: `Unsafe archive entry path: ${entry}` };
    }
    const normalized = entry.replace(/\\/g, "/");
    const segments = normalized.split("/").filter(Boolean);
    if (segments.some(seg => seg === "..")) {
      return { ok: false, reason: `Archive entry contains parent traversal: ${entry}` };
    }
    if (segments[0] !== "w64devkit") {
      return { ok: false, reason: `Unexpected archive root entry: ${entry}` };
    }
  }
  return { ok: true };
}

function verifyZipArchiveEntries(zipPath) {
  return new Promise((resolve, reject) => {
    execFile("tar.exe", ["-tf", zipPath], { shell: false, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        return reject(new Error(`Unable to inspect archive contents: ${err.message}`));
      }
      const entries = String(stdout || "").split(/\r?\n/).filter(Boolean);
      const verdict = validateArchiveEntries(entries);
      if (!verdict.ok) {
        return reject(new Error(verdict.reason));
      }
      resolve(entries.length);
    });
  });
}

// Detect local C++ compiler (portable toolchain, g++, clang++, or system MinGW/MSYS2/LLVM)
function detectCompiler(callback) {
  // 1. Check local portable toolchain in project folder first (zero install)
  const localCandidates = [
    path.join(WORKSPACE_DIR, "toolchain", "w64devkit", "bin", "g++.exe"),
    path.join(WORKSPACE_DIR, "toolchain", "bin", "g++.exe"),
    path.join(WORKSPACE_DIR, "w64devkit", "bin", "g++.exe")
  ];

  for (const p of localCandidates) {
    if (fs.existsSync(p)) {
      try {
        const out = execFileSync(p, ["--version"], { encoding: "utf-8", timeout: 3000, shell: false });
        const line = out.trim().split("\n")[0];
        return callback({ name: p, display: "Portable GCC", version: line, path: p, isPortable: true });
      } catch (e) {}
    }
  }

  // 2. Check system PATH for g++
  execFile("g++", ["--version"], { shell: false, timeout: 3000 }, (err1, stdout1) => {
    if (!err1 && stdout1) {
      const line = stdout1.trim().split("\n")[0];
      return callback({ name: "g++", display: "System g++", version: line, isPortable: false });
    }

    // 3. Check system PATH for clang++
    execFile("clang++", ["--version"], { shell: false, timeout: 3000 }, (err2, stdout2) => {
      if (!err2 && stdout2) {
        const line = stdout2.trim().split("\n")[0];
        return callback({ name: "clang++", display: "System clang++", version: line, isPortable: false });
      }

      // 4. Check standard Windows LLVM / MinGW / MSYS2 installation locations
      const candidatePaths = [
        "C:\\Program Files\\LLVM\\bin\\clang++.exe",
        path.join(process.env.LOCALAPPDATA || "", "Programs", "LLVM", "bin", "clang++.exe"),
        "C:\\msys64\\ucrt64\\bin\\g++.exe",
        "C:\\msys64\\mingw64\\bin\\g++.exe",
        "C:\\MinGW\\bin\\g++.exe"
      ];

      for (const p of candidatePaths) {
        if (fs.existsSync(p)) {
          try {
            const out = execFileSync(p, ["--version"], { encoding: "utf-8", timeout: 3000, shell: false });
            const line = out.trim().split("\n")[0];
            const display = p.toLowerCase().includes("clang") ? "LLVM Clang++" : "MinGW-w64 GCC";
            return callback({ name: p, display: display, version: line, path: p, isPortable: false });
          } catch (e) {}
        }
      }

      callback(null);
    });
  });
}

const server = http.createServer((req, res) => {
  applySecurityHeaders(res, false);

  // 0. Verify actual TCP peer is loopback
  if (!isLoopbackRemoteAddress(req.socket && req.socket.remoteAddress)) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: false, error: "Forbidden: Non-loopback client address rejected." }));
    return;
  }

  // 1. Host Header Validation (Prevent DNS rebinding & cross-port confusion)
  if (!isLoopbackHost(req.headers.host)) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: false, error: "Bad Request: Invalid or foreign Host header." }));
    return;
  }

  const origin = req.headers.origin;
  const isLoopbackOrigin = isAllowedLoopbackOrigin(origin);

  // 2. Reject foreign, null, or mismatched-port origins
  if (origin && !isLoopbackOrigin) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: false, error: "Forbidden: Cross-origin request denied." }));
    return;
  }

  // 3. Set strict CORS headers only for exact-port loopback origins
  if (origin && isLoopbackOrigin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Quing-Token, X-Quing-Challenge");
  }

  if (req.method === "OPTIONS") {
    res.writeHead(200);
    res.end();
    return;
  }

  // API Endpoint: Minimal Status Check + HMAC Challenge-Response for Launcher Auth
  const reqPathOnly = req.url.split("?")[0];
  if (req.method === "GET" && reqPathOnly === "/api/status") {
    const challenge = req.headers["x-quing-challenge"];
    const headers = { "Content-Type": "application/json" };
    if (typeof challenge === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(challenge)) {
      headers["X-Quing-Proof"] = crypto.createHmac("sha256", API_TOKEN).update(challenge).digest("hex");
    }
    res.writeHead(200, headers);
    res.end(JSON.stringify({
      online: true,
      appVersion: APP_VERSION
    }));
    return;
  }

  // API Endpoint: Graceful Shutdown (Authenticated)
  if (req.method === "POST" && reqPathOnly === "/api/shutdown") {
    if (!requireAuth(req, res)) return;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: true, message: "Companion server shutting down." }));
    cleanupRuntimeTokenFile();
    setTimeout(() => {
      process.exit(0);
    }, 250);
    return;
  }

  // API Endpoint: System Pipeline Status (Authenticated, sanitized without local filesystem paths)
  if (req.method === "GET" && reqPathOnly === "/api/system-status") {
    if (!requireAuth(req, res)) return;
    detectCompiler((compilerInfo) => {
      detectVsCode((vscodeInfo) => {
        checkWinget((wingetAvailable) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            server: { online: true, port: boundPort },
            compiler: compilerInfo ? {
              display: compilerInfo.display,
              version: compilerInfo.version,
              isPortable: Boolean(compilerInfo.isPortable)
            } : null,
            vscode: vscodeInfo ? {
              installed: Boolean(vscodeInfo.installed),
              version: vscodeInfo.version
            } : { installed: false, version: null },
            winget: wingetAvailable
          }));
        });
      });
    });
    return;
  }

  // API Endpoint: Run Setup Actions (Authenticated, locked against concurrent runs, SHA-256 verified)
  if (req.method === "POST" && reqPathOnly === "/api/setup/action") {
    if (!requireAuth(req, res)) return;
    readJsonBody(req, res, (err, payload) => {
      if (err) return;
      const action = typeof payload.action === "string" ? payload.action.trim() : "";
      if (!ALLOWED_SETUP_ACTIONS.has(action)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: false, error: `Unknown setup action: ${action}` }));
        return;
      }

      if (!acquireSetupLock(action)) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          success: false,
          inProgress: true,
          error: `A setup operation (${activeSetupAction}) is already in progress. Please wait for it to finish.`
        }));
        return;
      }

      let finished = false;
      const finishSetup = () => {
        if (finished) return;
        finished = true;
        releaseSetupLock(action);
        try { if (!res.writableEnded) res.end(); } catch (_) {}
      };

      const sendLine = (line) => {
        try {
          if (!res.writableEnded) res.write(line + "\n");
        } catch (_) {}
      };

      try {
        res.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Transfer-Encoding": "chunked",
          "X-Content-Type-Options": "nosniff"
        });

        if (action === "install-vscode") {
          detectVsCode((vscodeInfo) => {
            if (vscodeInfo.installed) {
              sendLine(`[Quing learn] Visual Studio Code is already installed on this system (${vscodeInfo.version || "Ready"}).`);
              sendLine("[SUCCESS] No installation needed.");
              finishSetup();
              return;
            }

            sendLine("[Quing learn] Initiating VS Code installation via winget...");
            sendLine("Command: winget install -e --id Microsoft.VisualStudioCode --accept-package-agreements --accept-source-agreements");

            const proc = spawn("winget", [
              "install", "-e", "--id", "Microsoft.VisualStudioCode",
              "--accept-package-agreements", "--accept-source-agreements"
            ], { shell: false, windowsHide: true });

            proc.stdout.on("data", d => sendLine(d.toString()));
            proc.stderr.on("data", d => sendLine(d.toString()));
            proc.on("error", procErr => {
              sendLine(`\n[ERROR] Unable to run winget: ${procErr.message}`);
              finishSetup();
            });
            proc.on("close", code => {
              sendLine(`\n[Quing learn] Process finished with exit code ${code}.`);
              if (code === 0) {
                sendLine("[SUCCESS] Visual Studio Code installed successfully!");
              }
              finishSetup();
            });
          });
          return;
        }

        if (action === "install-llvm") {
          detectCompiler((compilerInfo) => {
            if (compilerInfo) {
              sendLine(`[Quing learn] C++ compiler is already available: ${compilerInfo.display} (${compilerInfo.version}).`);
              sendLine("[SUCCESS] No installation needed.");
              finishSetup();
              return;
            }

            sendLine("[Quing learn] Initiating LLVM Clang installation via winget...");
            sendLine("Command: winget install -e --id LLVM.LLVM --accept-package-agreements --accept-source-agreements");

            const proc = spawn("winget", [
              "install", "-e", "--id", "LLVM.LLVM",
              "--accept-package-agreements", "--accept-source-agreements"
            ], { shell: false, windowsHide: true });

            proc.stdout.on("data", d => sendLine(d.toString()));
            proc.stderr.on("data", d => sendLine(d.toString()));
            proc.on("error", procErr => {
              sendLine(`\n[ERROR] Unable to run winget: ${procErr.message}`);
              finishSetup();
            });
            proc.on("close", code => {
              sendLine(`\n[Quing learn] Process finished with exit code ${code}.`);
              if (code === 0) {
                sendLine("[SUCCESS] LLVM Clang++ installed successfully!");
              }
              finishSetup();
            });
          });
          return;
        }

        if (action === "install-portable") {
          const toolchainDir = path.join(WORKSPACE_DIR, "toolchain");
          const finalDevkitDir = path.join(toolchainDir, "w64devkit");
          const existingGcc = path.join(finalDevkitDir, "bin", "g++.exe");
          if (fs.existsSync(existingGcc)) {
            sendLine("[Quing learn] Portable GCC is already installed.");
            sendLine("[SUCCESS] No download needed.");
            finishSetup();
            return;
          }

          sendLine("[Quing learn] Setting up Portable GCC Toolchain (w64devkit v1.23.0)...");
          fs.mkdirSync(toolchainDir, { recursive: true });
          if (fs.lstatSync(toolchainDir).isSymbolicLink()) {
            sendLine("[ERROR] Toolchain directory cannot be a symbolic link.");
            finishSetup();
            return;
          }

          const stagingDir = fs.mkdtempSync(path.join(toolchainDir, ".staging-"));
          const zipPath = path.join(stagingDir, "w64devkit-1.23.0.zip");
          const cleanupStaging = () => {
            try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch (_) {}
          };

          sendLine("1. Downloading portable GCC archive (~76MB archive) over HTTPS...");

          const curlProc = spawn("curl.exe", [
            "--fail",
            "--proto", "=https",
            "--proto-redir", "=https",
            "-L", "-#",
            "-o", zipPath,
            PORTABLE_TOOLCHAIN.url
          ], { shell: false, windowsHide: true });

          curlProc.stdout.on("data", d => sendLine(d.toString()));
          curlProc.stderr.on("data", d => sendLine(d.toString()));
          curlProc.on("error", curlErr => {
            cleanupStaging();
            sendLine(`\n[ERROR] Unable to run curl.exe: ${curlErr.message}`);
            finishSetup();
          });

          curlProc.on("close", async (curlCode) => {
            if (curlCode !== 0 || !fs.existsSync(zipPath)) {
              cleanupStaging();
              sendLine(`\n[ERROR] Download failed with code ${curlCode}.`);
              finishSetup();
              return;
            }

            try {
              sendLine("\n2. Verifying SHA-256 cryptographic checksum...");
              const hashCheck = await verifyFileSha256(zipPath, PORTABLE_TOOLCHAIN.sha256);
              if (!hashCheck.ok) {
                cleanupStaging();
                sendLine(`[ERROR] Checksum mismatch! Expected ${PORTABLE_TOOLCHAIN.sha256}, got ${hashCheck.actual}. Aborting extraction.`);
                finishSetup();
                return;
              }
              sendLine(`[PASS] SHA-256 verified (${PORTABLE_TOOLCHAIN.sha256.slice(0, 16)}...).`);

              sendLine("\n3. Inspecting archive paths before extraction...");
              const entryCount = await verifyZipArchiveEntries(zipPath);
              sendLine(`[PASS] Verified ${entryCount} archive entries inside w64devkit/.`);

              sendLine("\n4. Extracting toolchain archive into staging directory...");
              const tarProc = spawn("tar.exe", ["-xf", zipPath, "-C", stagingDir], {
                shell: false,
                windowsHide: true
              });
              tarProc.stdout.on("data", d => sendLine(d.toString()));
              tarProc.stderr.on("data", d => sendLine(d.toString()));
              tarProc.on("error", tarErr => {
                cleanupStaging();
                sendLine(`\n[ERROR] Unable to extract archive: ${tarErr.message}`);
                finishSetup();
              });
              tarProc.on("close", tarCode => {
                try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath); } catch (_) {}

                const stagedDevkitDir = path.join(stagingDir, "w64devkit");
                const stagedGcc = path.join(stagedDevkitDir, "bin", "g++.exe");
                if (tarCode !== 0 || !fs.existsSync(stagedGcc)) {
                  cleanupStaging();
                  sendLine(`\n[ERROR] Extraction failed or g++.exe missing (exit code ${tarCode}).`);
                  finishSetup();
                  return;
                }

                try {
                  if (fs.existsSync(finalDevkitDir)) {
                    fs.rmSync(finalDevkitDir, { recursive: true, force: true });
                  }
                  fs.renameSync(stagedDevkitDir, finalDevkitDir);
                  cleanupStaging();
                  sendLine("\n5. Portable compiler verified and activated.");
                  sendLine("[SUCCESS] Portable GCC is ready.");
                } catch (moveErr) {
                  cleanupStaging();
                  sendLine(`\n[ERROR] Failed to finalize toolchain directory: ${moveErr.message}`);
                }
                finishSetup();
              });
            } catch (verifyErr) {
              cleanupStaging();
              sendLine(`\n[ERROR] Integrity check failed: ${verifyErr.message}`);
              finishSetup();
            }
          });
          return;
        }
      } catch (err) {
        releaseSetupLock(action);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain" });
        }
        try { res.end(`Server Error: ${err.message}`); } catch (_) {}
      }
    });
    return;
  }

  // API Endpoint: Compile & Run C++ Locally (Authenticated)
  if (req.method === "POST" && reqPathOnly === "/api/run-cpp") {
    if (!requireAuth(req, res)) return;
    readJsonBody(req, res, (err, payload) => {
      if (err) return;
      try {
        const code = payload.code || "";
        const stdinData = payload.stdin || "";

        if (!code.trim()) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: false, error: "No C++ source code provided." }));
          return;
        }

        const unsafeReason = validateCppSourceForCompile(code);
        if (unsafeReason) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            success: false,
            compilerFound: true,
            compiled: false,
            compiler: "security-policy",
            output: unsafeReason,
            exitCode: 1
          }));
          return;
        }

        if (activeCompileRuns >= MAX_CONCURRENT_RUNS) {
          res.writeHead(429, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: false, error: "Server busy: too many concurrent compilation/execution jobs." }));
          return;
        }
        activeCompileRuns++;
        let slotReleased = false;
        const releaseRunSlot = () => {
          if (!slotReleased) {
            slotReleased = true;
            activeCompileRuns = Math.max(0, activeCompileRuns - 1);
          }
        };

        detectCompiler((compilerInfo) => {
          if (!compilerInfo) {
            releaseRunSlot();
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              success: false,
              compilerFound: false,
              error: "No C++ compiler detected.\nPlease use the Setup Assistant in the Workspace menu to download the portable compiler (~77 MB) or install LLVM."
            }));
            return;
          }

          const compiler = compilerInfo.name;
          const tempId = "cppcore_" + Date.now() + "_" + Math.floor(Math.random() * 10000);
          const tempBase = path.join(os.tmpdir(), tempId);
          const srcPath = tempBase + ".cpp";
          const exePath = tempBase + (process.platform === "win32" ? ".exe" : "");

          const cleanup = () => {
            releaseRunSlot();
            try { if (fs.existsSync(srcPath)) fs.unlinkSync(srcPath); } catch (e) {}
            try { if (fs.existsSync(exePath)) fs.unlinkSync(exePath); } catch (e) {}
          };

          fs.writeFileSync(srcPath, code, "utf-8");

          const compileChild = spawn(compiler, ["-std=c++17", "-Wall", "-O2", srcPath, "-o", exePath], {
            shell: false,
            windowsHide: true,
            detached: process.platform !== "win32"
          });
          let compileStdout = "";
          let compileStderr = "";
          let compileTimedOut = false;
          let compileTruncated = false;

          const compileWatchdog = setTimeout(() => {
            compileTimedOut = true;
            terminateProcessTree(compileChild);
          }, 15000);

          compileChild.stdout.on("data", (chunk) => {
            if (compileStdout.length < MAX_OUTPUT_BUFFER) {
              compileStdout += chunk.toString("utf-8", 0, MAX_OUTPUT_BUFFER - compileStdout.length);
              if (compileStdout.length >= MAX_OUTPUT_BUFFER && !compileTruncated) {
                compileTruncated = true;
                terminateProcessTree(compileChild);
              }
            }
          });

          compileChild.stderr.on("data", (chunk) => {
            if (compileStderr.length < MAX_OUTPUT_BUFFER) {
              compileStderr += chunk.toString("utf-8", 0, MAX_OUTPUT_BUFFER - compileStderr.length);
              if (compileStderr.length >= MAX_OUTPUT_BUFFER && !compileTruncated) {
                compileTruncated = true;
                terminateProcessTree(compileChild);
              }
            }
          });

          compileChild.on("error", (compileErr) => {
            clearTimeout(compileWatchdog);
            cleanup();
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              success: false,
              compilerFound: true,
              compiled: false,
              compiler: compilerInfo.display,
              compilerVersion: compilerInfo.version,
              output: sanitizeCompilerDiagnostics(compileErr.message, srcPath, os.tmpdir()),
              exitCode: 1
            }));
          });

          compileChild.on("close", (compileCode) => {
            clearTimeout(compileWatchdog);
            if (compileTimedOut || compileCode !== 0) {
              cleanup();
              const rawErr = compileTimedOut
                ? "Compilation timed out after 15 seconds."
                : (compileStderr || compileStdout || "Compilation failed");
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({
                success: false,
                compilerFound: true,
                compiled: false,
                compiler: compilerInfo.display,
                compilerVersion: compilerInfo.version,
                output: sanitizeCompilerDiagnostics(rawErr, srcPath, os.tmpdir()),
                exitCode: compileTimedOut ? 124 : (compileCode || 1)
              }));
              return;
            }

            // Binary compiled successfully -> Execute with safety timeout and buffer limit
            const execStart = Date.now();
            const child = spawn(exePath, [], {
              shell: false,
              windowsHide: true,
              detached: process.platform !== "win32"
            });
            let stdoutData = "";
            let stderrData = "";
            let timedOut = false;
            let outputTruncated = false;

            const terminateChild = () => terminateProcessTree(child);

            const watchdog = setTimeout(() => {
              timedOut = true;
              terminateChild();
            }, 8000);

            const formattedStdin = stdinData ? (stdinData.endsWith("\n") ? stdinData : stdinData + "\n") : "";
            if (formattedStdin) {
              try {
                child.stdin.write(formattedStdin);
              } catch (e) {}
            }
            try { child.stdin.end(); } catch (e) {}

            child.stdout.on("data", chunk => {
              if (stdoutData.length < MAX_OUTPUT_BUFFER) {
                const remaining = MAX_OUTPUT_BUFFER - stdoutData.length;
                stdoutData += chunk.toString("utf-8", 0, remaining);
                if (stdoutData.length >= MAX_OUTPUT_BUFFER && !outputTruncated) {
                  outputTruncated = true;
                  stdoutData += "\n[Output truncated: maximum 512KB buffer reached]";
                  terminateChild();
                }
              }
            });

            child.stderr.on("data", chunk => {
              if (stderrData.length < MAX_OUTPUT_BUFFER) {
                const remaining = MAX_OUTPUT_BUFFER - stderrData.length;
                stderrData += chunk.toString("utf-8", 0, remaining);
                if (stderrData.length >= MAX_OUTPUT_BUFFER && !outputTruncated) {
                  outputTruncated = true;
                  stderrData += "\n[Output truncated: maximum 512KB buffer reached]";
                  terminateChild();
                }
              }
            });

            child.on("close", (code) => {
              clearTimeout(watchdog);
              cleanup();
              const duration = Date.now() - execStart;
              let finalOutput = stdoutData;
              if (stderrData) {
                if (finalOutput && !finalOutput.endsWith("\n")) finalOutput += "\n";
                finalOutput += stderrData;
              }
              if (timedOut) {
                finalOutput += "\n[Process terminated: Execution exceeded safety limit (8s)]";
              }

              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({
                success: !timedOut && (code === 0),
                compilerFound: true,
                compiled: true,
                compiler: compilerInfo.display,
                compilerVersion: compilerInfo.version,
                output: finalOutput,
                exitCode: timedOut ? 124 : (code ?? 0),
                durationMs: duration
              }));
            });

            child.on("error", (err) => {
              clearTimeout(watchdog);
              cleanup();
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({
                success: false,
                compilerFound: true,
                compiled: true,
                compiler: compilerInfo.display,
                output: `Process execution error: ${err.message}`,
                exitCode: 1
              }));
            });
          });
        });
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // API Endpoint: Open in VS Code (Authenticated, shell-free, trusted workspace containment)
  if (req.method === "POST" && reqPathOnly === "/api/open-vscode") {
    if (!requireAuth(req, res)) return;
    readJsonBody(req, res, (err, data) => {
      if (err) return;
      try {
        const rootDir = typeof data.rootDir === "string" ? data.rootDir.trim() : "";
        const rawFileName = typeof data.fileName === "string" ? data.fileName.trim() : "main.cpp";
        const codeContent = typeof data.code === "string" ? data.code : "";
        const overwrite = data.overwrite === true;

        const resolved = resolveSafeWorkspaceTarget(rootDir, rawFileName);
        if (resolved.status !== 200) {
          res.writeHead(resolved.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: false, error: resolved.error }));
          return;
        }

        const targetPath = resolved.targetPath;

        if (fs.existsSync(targetPath)) {
          const existingStat = fs.lstatSync(targetPath);
          if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: false, error: "Forbidden: Target path is not a regular file." }));
            return;
          }
          if (!overwrite) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              success: false,
              exists: true,
              targetPath: targetPath,
              error: "File already exists. Confirm overwrite before replacing."
            }));
            return;
          }
        }

        const flags = overwrite
          ? (fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0))
          : (fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL);

        const fd = fs.openSync(targetPath, flags, 0o644);
        try {
          fs.writeFileSync(fd, codeContent, "utf-8");
        } finally {
          fs.closeSync(fd);
        }

        // Launch VS Code using argument array and shell: false
        detectVsCode((vscodeInfo) => {
          if (!vscodeInfo || !vscodeInfo.installed || !vscodeInfo.exePath) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              success: true,
              targetPath: targetPath,
              vscodeLaunched: false,
              message: `Saved to ${targetPath}, but VS Code could not be launched automatically.`
            }));
            return;
          }

          let responded = false;
          const finish = (vscodeLaunched) => {
            if (responded) return;
            responded = true;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              success: true,
              targetPath: targetPath,
              vscodeLaunched: vscodeLaunched,
              message: vscodeLaunched
                ? `Saved to ${targetPath} and opened in VS Code.`
                : `Saved to ${targetPath}, but VS Code could not be launched automatically.`
            }));
          };

          try {
            const child = spawn(vscodeInfo.exePath, [targetPath], {
              shell: false,
              detached: true,
              stdio: "ignore",
              windowsHide: true
            });
            child.on("spawn", () => {
              try { child.unref(); } catch (_) {}
              finish(true);
            });
            child.on("error", () => finish(false));
          } catch (_) {
            finish(false);
          }
        });
      } catch (err) {
        if (err && err.code === "EEXIST") {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: false, exists: true, error: "File already exists. Confirm overwrite before replacing." }));
          return;
        }
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Static File Serving with explicit public-asset allowlist and symlink-free containment
  const reqPath = req.url.split("?")[0];
  const staticResolved = resolveSafeStaticFile(reqPath);
  if (staticResolved.status !== 200) {
    res.writeHead(staticResolved.status, { "Content-Type": "text/plain" });
    res.end(staticResolved.error);
    return;
  }

  const safePath = staticResolved.filePath;
  const ext = path.extname(safePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const isHtml = staticResolved.relPosix === "index.html";
  applySecurityHeaders(res, isHtml);

  if (isHtml) {
    fs.readFile(safePath, "utf8", (readErr, html) => {
      if (readErr) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("Internal Server Error");
        return;
      }
      const injected = html.replace(
        /<meta\s+name=["']quing-api-token["']\s+content=["'][^"']*["']\s*>/i,
        `<meta name="quing-api-token" content="${API_TOKEN}">`
      );
      res.writeHead(200, {
        "Content-Type": contentType,
        "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
        "Pragma": "no-cache",
        "Expires": "0"
      });
      res.end(injected);
    });
    return;
  }

  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    "Pragma": "no-cache",
    "Expires": "0"
  });
  fs.createReadStream(safePath).pipe(res);
});

process.on("SIGINT", () => {
  cleanupRuntimeTokenFile();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cleanupRuntimeTokenFile();
  process.exit(0);
});
process.on("exit", cleanupRuntimeTokenFile);

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    boundPort = server.address().port;
    writeRuntimeTokenFile(boundPort);
    console.log("===========================================================");
    console.log(` Quing learn (learn.quing) — C++ Core Companion Server`);
    console.log(` http://${HOST}:${boundPort}`);
    console.log(` QUING_READY port=${boundPort}`);
    console.log(` Native C++ compilation & VS Code sync active.`);
    console.log(` Bound securely to loopback (${HOST}).`);
    console.log(` Press Ctrl+C to stop.`);
    console.log("===========================================================");
  });
} else {
  module.exports = {
    PORTABLE_TOOLCHAIN,
    acquireSetupLock,
    releaseSetupLock,
    verifyFileSha256,
    validateArchiveEntries
  };
}
