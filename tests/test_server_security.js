// tests/test_server_security.js - Zero-dependency security test suite for Companion Servers
const http = require("http");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");

const TEST_HOST = "127.0.0.1";
const TEST_TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
const TEST_WORKSPACE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "quing-test-ws-"));

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function makeRequest(options, postData = null) {
  if (postData) {
    options.headers = options.headers || {};
    if (!options.headers["Content-Length"]) {
      options.headers["Content-Length"] = Buffer.byteLength(postData);
    }
  }
  return new Promise((resolve, reject) => {
    let resolved = false;
    const req = http.request(options, res => {
      let data = "";
      res.on("data", chunk => { data += chunk; });
      res.on("end", () => {
        if (!resolved) {
          resolved = true;
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: data
          });
        }
      });
    });

    req.on("error", err => {
      if (!resolved) {
        resolved = true;
        reject(err);
      }
    });

    if (postData) {
      try {
        req.write(postData);
      } catch (_) {}
    }
    try {
      req.end();
    } catch (_) {}
  });
}

async function testServer(serverCommand, serverArgs, serverName, testPort) {
  console.log(`\n==================================================`);
  console.log(` Testing Security: ${serverName} (Port ${testPort})`);
  console.log(`==================================================`);

  // Verify server refuses non-loopback bind host at startup
  const badBind = spawnSync(serverCommand, serverArgs, {
    cwd: path.join(__dirname, ".."),
    env: Object.assign({}, process.env, {
      QUING_PORT: String(testPort),
      QUING_HOST: "0.0.0.0",
      QUING_API_TOKEN: TEST_TOKEN
    }),
    encoding: "utf8",
    timeout: 5000
  });
  assert.notStrictEqual(badBind.status, 0, `${serverName} must refuse non-loopback QUING_HOST=0.0.0.0`);
  console.log(`[PASS] ${serverName} refused non-loopback bind host (0.0.0.0).`);

  const serverProc = spawn(serverCommand, serverArgs, {
    cwd: path.join(__dirname, ".."),
    env: Object.assign({}, process.env, {
      QUING_PORT: String(testPort),
      QUING_HOST: TEST_HOST,
      QUING_API_TOKEN: TEST_TOKEN,
      QUING_WORKSPACE_ROOT: TEST_WORKSPACE_ROOT
    }),
    stdio: ["ignore", "pipe", "pipe"]
  });

  serverProc.stderr.on("data", d => {
    console.error(`[${serverName} stderr] ${d.toString().trim()}`);
  });

  // Wait for server readiness
  let online = false;
  for (let i = 0; i < 25; i++) {
    await sleep(200);
    try {
      const res = await makeRequest({
        host: TEST_HOST,
        port: testPort,
        path: "/api/status",
        method: "GET",
        headers: { Host: `localhost:${testPort}` }
      });
      if (res.statusCode === 200) {
        online = true;
        break;
      }
    } catch (_) {}
  }

  assert.strictEqual(online, true, `${serverName} failed to start on ${TEST_HOST}:${testPort}`);
  console.log(`[PASS] ${serverName} started and bound to loopback (${TEST_HOST}).`);

  try {
    // Test 1: Reject Foreign / Malicious Origin on POST
    console.log("[Test 1] Testing rejection of foreign Origin on /api/run-cpp...");
    const foreignRes = await makeRequest({
      host: TEST_HOST,
      port: testPort,
      path: "/api/run-cpp",
      method: "POST",
      headers: {
        Host: `localhost:${testPort}`,
        Origin: "https://malicious-site.example.com",
        "Content-Type": "application/json"
      }
    }, JSON.stringify({ code: "int main() {}" }));

    assert.strictEqual(foreignRes.statusCode, 403, "Foreign origin should be rejected with 403 Forbidden");
    console.log("[PASS] Foreign Origin rejected with 403 Forbidden.");

    // Test 2: Reject Origin: null (Sandboxed iframe attack protection)
    console.log("[Test 2] Testing rejection of Origin: null on /api/run-cpp...");
    const nullOriginRes = await makeRequest({
      host: TEST_HOST,
      port: testPort,
      path: "/api/run-cpp",
      method: "POST",
      headers: {
        Host: `localhost:${testPort}`,
        Origin: "null",
        "Content-Type": "application/json"
      }
    }, JSON.stringify({ code: "int main() {}" }));

    assert.strictEqual(nullOriginRes.statusCode, 403, "Origin: null must be rejected with 403 Forbidden");
    console.log("[PASS] Origin: null rejected with 403 Forbidden.");

    // Test 3: Reject Foreign / Invalid Host header (DNS Rebinding protection)
    console.log("[Test 3] Testing rejection of foreign Host header...");
    const foreignHostRes = await makeRequest({
      host: TEST_HOST,
      port: testPort,
      path: "/api/status",
      method: "GET",
      headers: {
        Host: "attacker-domain.com"
      }
    });

    assert.strictEqual(foreignHostRes.statusCode, 400, "Foreign Host header must be rejected with 400 Bad Request");
    console.log("[PASS] Foreign Host header rejected with 400 Bad Request.");

    // Test 3b: Reject mismatched port in Host header
    console.log("[Test 3b] Testing rejection of mismatched-port Host header...");
    const wrongPortHostRes = await makeRequest({
      host: TEST_HOST,
      port: testPort,
      path: "/api/status",
      method: "GET",
      headers: {
        Host: "localhost:9999"
      }
    });
    assert.strictEqual(wrongPortHostRes.statusCode, 400, "Mismatched-port Host header must be rejected with 400");
    console.log("[PASS] Mismatched-port Host header rejected with 400 Bad Request.");

    // Test 3c: Reject arbitrary localhost port Origin
    console.log("[Test 3c] Testing rejection of arbitrary localhost port Origin...");
    const otherPortOriginRes = await makeRequest({
      host: TEST_HOST,
      port: testPort,
      path: "/api/status",
      method: "GET",
      headers: {
        Host: `localhost:${testPort}`,
        Origin: "http://localhost:31337"
      }
    });
    assert.strictEqual(otherPortOriginRes.statusCode, 403, "Different localhost port Origin must be rejected with 403");
    assert.strictEqual(otherPortOriginRes.headers["access-control-allow-origin"], undefined, "No ACAO header may be returned for foreign localhost port");
    console.log("[PASS] Arbitrary localhost port Origin rejected with 403 Forbidden.");

    // Test 3d: Reject unauthenticated API requests & verify HMAC challenge-response
    console.log("[Test 3d] Testing token authentication and HMAC status proof...");
    const unauthRunRes = await makeRequest({
      host: TEST_HOST,
      port: testPort,
      path: "/api/run-cpp",
      method: "POST",
      headers: {
        Host: `localhost:${testPort}`,
        Origin: `http://localhost:${testPort}`,
        "Content-Type": "application/json"
      }
    }, JSON.stringify({ code: "int main() {}" }));
    assert.strictEqual(unauthRunRes.statusCode, 401, "Missing X-Quing-Token must be rejected with 401");

    const challenge = "testchallenge12345";
    const proofRes = await makeRequest({
      host: TEST_HOST,
      port: testPort,
      path: "/api/status",
      method: "GET",
      headers: {
        Host: `localhost:${testPort}`,
        "X-Quing-Challenge": challenge
      }
    });
    assert.strictEqual(proofRes.statusCode, 200);
    const expectedProof = crypto.createHmac("sha256", TEST_TOKEN).update(challenge).digest("hex");
    assert.strictEqual(proofRes.headers["x-quing-proof"], expectedProof, "Status endpoint must return valid HMAC proof");
    console.log("[PASS] Token authentication and HMAC status proof verified.");

    // Test 4: Accept Exact-Port Loopback Origin + Valid Token
    console.log("[Test 4] Testing acceptance of exact-port loopback Origin with token...");
    const validOriginRes = await makeRequest({
      host: TEST_HOST,
      port: testPort,
      path: "/api/run-cpp",
      method: "POST",
      headers: {
        Host: `localhost:${testPort}`,
        Origin: `http://localhost:${testPort}`,
        "X-Quing-Token": TEST_TOKEN,
        "Content-Type": "application/json"
      }
    }, JSON.stringify({ code: '#include <iostream>\nint main() { std::cout << "SECURE_OK"; return 0; }' }));

    assert.strictEqual(validOriginRes.statusCode, 200, "Valid loopback origin with token should receive 200 OK");
    assert.strictEqual(validOriginRes.headers["access-control-allow-origin"], `http://localhost:${testPort}`);
    console.log("[PASS] Exact-port loopback Origin accepted with valid token.");

    // Test 5: Reject Oversized Body (> 512KB)
    console.log("[Test 5] Testing rejection of oversized request payload (> 512KB)...");
    const oversizedPayload = JSON.stringify({ code: "x".repeat(600 * 1024) });
    let payloadBlocked = false;
    try {
      const payloadRes = await makeRequest({
        host: TEST_HOST,
        port: testPort,
        path: "/api/run-cpp",
        method: "POST",
        headers: {
          Host: `localhost:${testPort}`,
          Origin: `http://localhost:${testPort}`,
          "X-Quing-Token": TEST_TOKEN,
          "Content-Type": "application/json"
        }
      }, oversizedPayload);

      if (payloadRes.statusCode === 413) {
        payloadBlocked = true;
      }
    } catch (err) {
      // Server dropped connection upon detecting oversized payload
      if (err.code === "ECONNRESET" || err.code === "EPIPE") {
        payloadBlocked = true;
      } else {
        throw err;
      }
    }

    assert.strictEqual(payloadBlocked, true, "Oversized payload must be rejected or closed with 413");
    console.log("[PASS] Oversized payload blocked successfully.");

    // Test 5a: Negative or invalid Content-Length rejection (HTTP request framing / DoS)
    if (serverName.includes("Python")) {
      const negLenRes = await makeRequest({
        host: TEST_HOST,
        port: testPort,
        path: "/api/run-cpp",
        method: "POST",
        headers: {
          Host: `localhost:${testPort}`,
          Origin: `http://localhost:${testPort}`,
          "X-Quing-Token": TEST_TOKEN,
          "Content-Type": "application/json",
          "Content-Length": "-5"
        }
      });
      assert.strictEqual(negLenRes.statusCode, 400, "Negative Content-Length must be rejected with 400 Bad Request");
      console.log("[PASS] Negative Content-Length rejected with 400 Bad Request.");
    }

    // Test 5b: Block unsafe #include / preprocessor local file disclosure
    console.log("[Test 5b] Testing compiler diagnostic file disclosure protection...");
    const secretProbePath = path.join(TEST_WORKSPACE_ROOT, "secret_probe.txt");
    fs.writeFileSync(secretProbePath, "QUING_SECRET_DIAGNOSTIC_MARKER_9911\n", "utf-8");
    const unsafeCodes = [
      `#include "${secretProbePath.replace(/\\/g, "/")}"\nint main() { return 0; }`,
      `#include </etc/passwd>\nint main() { return 0; }`,
      `#include <../secret_probe.txt>\nint main() { return 0; }`,
      `#include_next <iostream>\nint main() { return 0; }`,
      `#define HDR "${secretProbePath.replace(/\\/g, "/")}"\n#include HDR\nint main() { return 0; }`
    ];
    for (const badCode of unsafeCodes) {
      const badRes = await makeRequest({
        host: TEST_HOST,
        port: testPort,
        path: "/api/run-cpp",
        method: "POST",
        headers: {
          Host: `localhost:${testPort}`,
          Origin: `http://localhost:${testPort}`,
          "X-Quing-Token": TEST_TOKEN,
          "Content-Type": "application/json"
        }
      }, JSON.stringify({ code: badCode, stdin: "" }));
      assert.strictEqual(badRes.statusCode, 200);
      const parsedBad = JSON.parse(badRes.body);
      assert.strictEqual(parsedBad.compiled, false, "Unsafe #include must not compile");
      assert(
        !String(parsedBad.output || "").includes("QUING_SECRET_DIAGNOSTIC_MARKER_9911"),
        "Compiler diagnostics must never disclose local file contents"
      );
      assert(
        String(parsedBad.output || "").includes("Blocked unsafe"),
        "Unsafe preprocessor directive must be explicitly blocked"
      );
    }
    console.log("[PASS] Compiler diagnostic local file disclosure blocked.");

    // Test 6: Path Traversal Protection in /api/open-vscode
    console.log("[Test 6] Testing path traversal rejection in /api/open-vscode...");
    const traversalRes = await makeRequest({
      host: TEST_HOST,
      port: testPort,
      path: "/api/open-vscode",
      method: "POST",
      headers: {
        Host: `localhost:${testPort}`,
        Origin: `http://localhost:${testPort}`,
        "X-Quing-Token": TEST_TOKEN,
        "Content-Type": "application/json"
      }
    }, JSON.stringify({
      rootDir: path.join(__dirname, "temp_workspace"),
      fileName: "../../escaped.txt",
      code: "evil"
    }));

    assert.strictEqual(traversalRes.statusCode, 400, "Path traversal sequence in filename must be rejected with 400");
    console.log("[PASS] Path traversal in /api/open-vscode rejected with 400 Bad Request.");

    // Test 6b: Arbitrary rootDir and command injection rejection + overwrite protection
    console.log("[Test 6b] Testing arbitrary rootDir rejection and overwrite protection in /api/open-vscode...");
    const arbitraryRootRes = await makeRequest({
      host: TEST_HOST,
      port: testPort,
      path: "/api/open-vscode",
      method: "POST",
      headers: {
        Host: `localhost:${testPort}`,
        Origin: `http://localhost:${testPort}`,
        "X-Quing-Token": TEST_TOKEN,
        "Content-Type": "application/json"
      }
    }, JSON.stringify({
      rootDir: path.join(os.tmpdir(), "outside_unauthorized_root"),
      fileName: "main.cpp",
      code: "int main() { return 0; }"
    }));
    assert.strictEqual(arbitraryRootRes.statusCode, 403, "Arbitrary rootDir outside trusted workspace must be rejected with 403");

    const shellInjectRes = await makeRequest({
      host: TEST_HOST,
      port: testPort,
      path: "/api/open-vscode",
      method: "POST",
      headers: {
        Host: `localhost:${testPort}`,
        Origin: `http://localhost:${testPort}`,
        "X-Quing-Token": TEST_TOKEN,
        "Content-Type": "application/json"
      }
    }, JSON.stringify({
      rootDir: '"; echo INJECTED > pwned.txt; "',
      fileName: "main.cpp",
      code: "int main() { return 0; }"
    }));
    assert.strictEqual(shellInjectRes.statusCode, 400, "Command injection characters in rootDir must be rejected with 400");
    assert.strictEqual(fs.existsSync(path.join(__dirname, "..", "pwned.txt")), false, "Injected shell command must never execute");

    const uniqueFile = `safe_${Date.now()}.cpp`;
    const validWriteRes = await makeRequest({
      host: TEST_HOST,
      port: testPort,
      path: "/api/open-vscode",
      method: "POST",
      headers: {
        Host: `localhost:${testPort}`,
        Origin: `http://localhost:${testPort}`,
        "X-Quing-Token": TEST_TOKEN,
        "Content-Type": "application/json"
      }
    }, JSON.stringify({
      rootDir: "lesson_sub",
      fileName: uniqueFile,
      code: "int main() { return 0; }"
    }));
    assert.strictEqual(validWriteRes.statusCode, 200, "Authorized workspace write should succeed");

    const overwriteBlockedRes = await makeRequest({
      host: TEST_HOST,
      port: testPort,
      path: "/api/open-vscode",
      method: "POST",
      headers: {
        Host: `localhost:${testPort}`,
        Origin: `http://localhost:${testPort}`,
        "X-Quing-Token": TEST_TOKEN,
        "Content-Type": "application/json"
      }
    }, JSON.stringify({
      rootDir: "lesson_sub",
      fileName: uniqueFile,
      code: "int main() { return 1; }"
    }));
    assert.strictEqual(overwriteBlockedRes.statusCode, 409, "Existing file must not be overwritten silently without overwrite=true");
    console.log("[PASS] Workspace containment, shell-free VS Code launch, and overwrite protection verified.");

    // Test 7: Static file path traversal protection
    console.log("[Test 7] Testing static file path traversal rejection...");
    const staticTraversalRes = await makeRequest({
      host: TEST_HOST,
      port: testPort,
      path: "/../../Windows/win.ini",
      method: "GET",
      headers: {
        Host: `localhost:${testPort}`
      }
    });

    assert.strictEqual(staticTraversalRes.statusCode, 403, "Static file path traversal must be rejected with 403");
    console.log("[PASS] Static file traversal rejected with 403 Forbidden.");

    // Test 7b: Block .git exposure, repo internals, directory listing, symlink/junction traversal, and verify security headers
    console.log("[Test 7b] Testing .git block, asset allowlist, symlink protection, and framing headers...");
    for (const blockedPath of ["/.git/config", "/.git/", "/dev_server.js", "/dev_server.py", "/src/", "/README.md"]) {
      const blockedRes = await makeRequest({
        host: TEST_HOST,
        port: testPort,
        path: blockedPath,
        method: "GET",
        headers: { Host: `localhost:${testPort}` }
      });
      assert.strictEqual(blockedRes.statusCode, 403, `Sensitive or non-public path ${blockedPath} must return 403`);
    }

    const indexRes = await makeRequest({
      host: TEST_HOST,
      port: testPort,
      path: "/",
      method: "GET",
      headers: { Host: `localhost:${testPort}` }
    });
    assert.strictEqual(indexRes.statusCode, 200, "GET / must return 200 OK");
    assert.strictEqual(indexRes.headers["x-frame-options"], "DENY", "X-Frame-Options: DENY must be present");
    assert.strictEqual(indexRes.headers["x-content-type-options"], "nosniff", "X-Content-Type-Options: nosniff must be present");
    const cspHeader = indexRes.headers["content-security-policy"] || "";
    assert(
      cspHeader.includes("frame-ancestors 'none'") &&
      cspHeader.includes("script-src 'self'") &&
      !cspHeader.includes("'unsafe-eval'"),
      "HTML response must include strict CSP with frame-ancestors 'none' and script-src 'self' without unsafe-eval"
    );

    const junctionPath = path.join(__dirname, "..", "fonts", "_sec_test_junction");
    try {
      fs.symlinkSync(TEST_WORKSPACE_ROOT, junctionPath, process.platform === "win32" ? "junction" : "dir");
      const junctionRes = await makeRequest({
        host: TEST_HOST,
        port: testPort,
        path: "/fonts/_sec_test_junction/test.ttf",
        method: "GET",
        headers: { Host: `localhost:${testPort}` }
      });
      assert.strictEqual(junctionRes.statusCode, 403, "Symlink/junction traversal inside public folder must return 403");
    } finally {
      try { fs.rmSync(junctionPath, { recursive: true, force: true }); } catch (_) {}
    }
    console.log("[PASS] .git metadata block, asset allowlist, symlink rejection, and framing headers verified.");

    // Test 8: Setup action authentication and validation (Node.js only)
    if (serverName.includes("Node.js")) {
      const unauthSetupRes = await makeRequest({
        host: TEST_HOST,
        port: testPort,
        path: "/api/setup/action",
        method: "POST",
        headers: {
          Host: `localhost:${testPort}`,
          Origin: `http://localhost:${testPort}`,
          "Content-Type": "application/json"
        }
      }, JSON.stringify({ action: "install-portable" }));
      assert.strictEqual(unauthSetupRes.statusCode, 401, "Unauthenticated /api/setup/action must return 401");

      const badActionRes = await makeRequest({
        host: TEST_HOST,
        port: testPort,
        path: "/api/setup/action",
        method: "POST",
        headers: {
          Host: `localhost:${testPort}`,
          Origin: `http://localhost:${testPort}`,
          "X-Quing-Token": TEST_TOKEN,
          "Content-Type": "application/json"
        }
      }, JSON.stringify({ action: "arbitrary-shell" }));
      assert.strictEqual(badActionRes.statusCode, 400, "Unknown setup action must return 400");
      console.log("[PASS] Setup endpoint authentication and action allowlist verified.");
    }

    console.log(`[SUMMARY] ${serverName}: ALL SECURITY REGRESSION CHECKS PASSED!`);
  } finally {
    try {
      await makeRequest({
        host: TEST_HOST,
        port: testPort,
        path: "/api/shutdown",
        method: "POST",
        headers: {
          Host: `localhost:${testPort}`,
          Origin: `http://localhost:${testPort}`,
          "X-Quing-Token": TEST_TOKEN
        }
      });
    } catch (_) {}
    serverProc.kill("SIGKILL");
    await sleep(300);
  }
}

async function testSetupHelpers() {
  const serverMod = require("../dev_server.js");
  assert.strictEqual(
    serverMod.PORTABLE_TOOLCHAIN.sha256,
    "5c7dce6762be3e0dba648a9317790444c0e2f1ef3e677315c115727d7a549539",
    "Portable toolchain SHA-256 must be pinned"
  );

  // Setup lock concurrency check
  assert.strictEqual(serverMod.acquireSetupLock("install-portable"), true);
  assert.strictEqual(serverMod.acquireSetupLock("install-llvm"), false, "Concurrent setup action must be rejected by lock");
  serverMod.releaseSetupLock("install-llvm");
  assert.strictEqual(serverMod.acquireSetupLock("install-llvm"), false, "Wrong action must not release another action's lock");
  serverMod.releaseSetupLock("install-portable");
  assert.strictEqual(serverMod.acquireSetupLock("install-llvm"), true);
  serverMod.releaseSetupLock("install-llvm");

  // Archive entry validation checks
  assert.strictEqual(serverMod.validateArchiveEntries(["w64devkit/bin/g++.exe"]).ok, true);
  assert.strictEqual(serverMod.validateArchiveEntries(["w64devkit/../../evil.exe"]).ok, false);
  assert.strictEqual(serverMod.validateArchiveEntries(["/etc/passwd"]).ok, false);
  assert.strictEqual(serverMod.validateArchiveEntries(["C:\\Windows\\evil.dll"]).ok, false);
  assert.strictEqual(serverMod.validateArchiveEntries(["otherdir/bin/g++.exe"]).ok, false);

  // SHA-256 verification checks
  const tmpFile = path.join(TEST_WORKSPACE_ROOT, "checksum_probe.bin");
  fs.writeFileSync(tmpFile, "quing-verify-probe", "utf8");
  const expected = crypto.createHash("sha256").update("quing-verify-probe").digest("hex");
  const goodHash = await serverMod.verifyFileSha256(tmpFile, expected);
  assert.strictEqual(goodHash.ok, true);
  const badHash = await serverMod.verifyFileSha256(tmpFile, "0".repeat(64));
  assert.strictEqual(badHash.ok, false, "Mismatched SHA-256 must fail verification");
  console.log("[PASS] Portable toolchain SHA-256, archive entry validation, and setup mutex verified.");
}

function verifyBrowserIsolation() {
  console.log("\n[Browser Isolation] Verifying sandboxed simulator, CSP, and apiPort validation...");
  const rootDir = path.join(__dirname, "..");
  const indexHtml = fs.readFileSync(path.join(rootDir, "index.html"), "utf-8");
  const bootstrapJs = fs.readFileSync(path.join(rootDir, "src", "core", "bootstrap.js"), "utf-8");
  const simulatorJs = fs.readFileSync(path.join(rootDir, "simulator.js"), "utf-8");

  assert(!/<script\b(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), "index.html must not contain inline <script> tags");
  assert(!/\son(?:error|load|click|submit|change)\s*=/i.test(indexHtml), "index.html must not contain inline event handlers");
  assert(
    indexHtml.includes('http-equiv="Content-Security-Policy"') &&
    indexHtml.includes("script-src 'self'") &&
    !indexHtml.includes("'unsafe-eval'"),
    "index.html must enforce a strict Content-Security-Policy without unsafe-eval"
  );
  assert(
    bootstrapJs.includes("parsedPort >= 1 && parsedPort <= 65535"),
    "src/core/bootstrap.js must strictly validate numeric apiPort"
  );
  assert(
    simulatorJs.includes('setAttribute("sandbox", "allow-scripts")') &&
    !simulatorJs.includes("allow-same-origin") &&
    simulatorJs.includes("connect-src 'none'"),
    "simulator.js must isolate transpiled code in an opaque-origin sandboxed iframe with connect-src 'none'"
  );

  const launcherCs = fs.readFileSync(path.join(rootDir, "launcher.cs"), "utf-8");
  assert(
    launcherCs.includes("QUING_API_TOKEN") &&
    launcherCs.includes("VerifyServerProof") &&
    launcherCs.includes("HMACSHA256"),
    "launcher.cs must generate a per-launch QUING_API_TOKEN and verify server HMAC proof"
  );
  assert(
    launcherCs.includes('"0"') &&
    launcherCs.includes("WaitForBoundPort") &&
    !launcherCs.includes("GetAvailablePort"),
    "launcher.cs must bind ephemeral port 0 via QUING_READY stdout handshake without TOCTOU port probing"
  );
  assert(
    launcherCs.includes("ComputeSha256Hex") &&
    launcherCs.includes("FileAttributes.ReparsePoint"),
    "launcher.cs must verify SHA-256 hashes of extracted payload files and reject reparse points"
  );

  const releaseYml = fs.readFileSync(path.join(rootDir, ".github", "workflows", "release.yml"), "utf-8");
  const ciYml = fs.readFileSync(path.join(rootDir, ".github", "workflows", "ci.yml"), "utf-8");
  assert(
    releaseYml.includes("permissions: {}") &&
    releaseYml.includes("persist-credentials: false") &&
    releaseYml.includes("actions/attest-build-provenance@") &&
    !/@v\d+/.test(releaseYml),
    "release.yml must enforce least-privilege permissions, pin actions by SHA, and generate build provenance"
  );
  assert(
    ciYml.includes("node tests/run.js") &&
    ciYml.includes("persist-credentials: false") &&
    !/@v\d+/.test(ciYml),
    "ci.yml must run node tests/run.js with SHA-pinned actions"
  );
  console.log("[PASS] Browser simulator isolation, CSP, apiPort validation, launcher, and workflow hardening verified.");
}

async function runAll() {
  verifyBrowserIsolation();
  const nodeServer = path.join(__dirname, "..", "dev_server.js");
  const pyServer = path.join(__dirname, "..", "dev_server.py");

  try {
    await testSetupHelpers();

    // Test Node.js Companion Server
    await testServer(process.execPath, [nodeServer], "Node.js dev_server.js", 8991);

    // Test Python Companion Server
    await testServer("python", [pyServer], "Python dev_server.py", 8992);
  } finally {
    try { fs.rmSync(TEST_WORKSPACE_ROOT, { recursive: true, force: true }); } catch (_) {}
  }

  console.log("\n==================================================");
  console.log(" COMPANION SERVER SECURITY REGRESSION SUITE PASSED");
  console.log("==================================================");
}

runAll().catch(err => {
  console.error("\n[FATAL] Test Suite Failure:", err);
  process.exit(1);
});
