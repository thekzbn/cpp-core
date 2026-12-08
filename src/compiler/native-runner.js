// src/compiler/native-runner.js - Direct execution via local companion server and GCC/Clang
(function () {
  "use strict";

  async function runNative(source, stdin) {
    var result = {
      serverOnline: false,
      compilerFound: false,
      compiled: false,
      success: false,
      exitCode: null,
      durationMs: null,
      compilerLabel: "GCC",
      output: "",
      raw: null
    };

    try {
      var signal =
        typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(20000)
          : undefined;

      var headers = window.QuingApp && typeof window.QuingApp.getApiHeaders === "function"
        ? window.QuingApp.getApiHeaders(true)
        : { "Content-Type": "application/json" };

      var resp = await fetch(window.QuingApp.apiBase + "/api/run-cpp", {
        method: "POST",
        headers: headers,
        body: JSON.stringify({ code: source, stdin: stdin || "" }),
        signal: signal
      });

      if (!resp.ok) {
        return result;
      }

      var data = await resp.json();
      result.serverOnline = true;
      result.raw = data;

      if (!data.compilerFound) {
        return result;
      }

      result.compilerFound = true;
      result.compiled = !!data.compiled;
      result.success = !!data.success;
      result.exitCode = data.exitCode ?? 0;
      result.durationMs = data.durationMs;

      var label = data.compiler
        ? data.compiler.replace(/^"(.+)"$/, "$1").split(/[\/\\]/).pop().replace(/\.exe$/i, "")
        : "GCC";
      result.compilerLabel = label;

      var duration = data.durationMs != null ? " (" + data.durationMs + " ms)" : "";
      var text = data.output || "";

      if (!data.compiled) {
        result.output =
          "Compilation error (" +
          label +
          "):\n" +
          text +
          "\nReview the compiler diagnostics, fix the reported source line, and run again." +
          "\n\n--------------------------------\nProcess terminated with exit code " +
          (data.exitCode ?? 1) +
          ".";
      } else {
        if (!text.endsWith("\n") && text.length > 0) text += "\n";
        if (data.exitCode === 124) {
          text += "[Watchdog timeout: execution exceeded the 8-second safety limit.]\nReduce or bound loops and retry with smaller input.\n";
        } else if (data.exitCode !== 0) {
          text += "[Runtime error: program exited unsuccessfully.]\nCheck the failing input and runtime conditions, then try again.\n";
        }
        text +=
          "\n--------------------------------\nProcess finished with exit code " +
          (data.exitCode ?? 0) +
          duration;
        result.output = text;
      }

      return result;
    } catch (_) {
      // Server offline
      return result;
    }
  }

  window.QuingApp = window.QuingApp || {};
  window.QuingApp.nativeRunner = {
    run: runNative
  };
})();
