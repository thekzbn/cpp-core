#!/usr/bin/env python3
"""
dev_server.py - Companion Server for C++ Interactive Learning Platform
Provides local static serving, native C++ compilation/execution, and VS Code integration.
Zero external dependencies (uses Python standard library only).
Hardened for secure local execution on loopback.
"""

import os
import re
import sys
import hmac
import json
import stat
import time
import shutil
import atexit
import signal
import hashlib
import secrets
import tempfile
import threading
import subprocess
from urllib.parse import urlparse, unquote
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler

raw_port = os.environ.get("QUING_PORT", "8000").strip()
try:
    PORT = int(raw_port)
    if PORT < 0 or PORT > 65535:
        PORT = 8000
except ValueError:
    PORT = 8000

BOUND_PORT = PORT

raw_host = os.environ.get("QUING_HOST", "127.0.0.1").strip()
if raw_host.lower() not in {"127.0.0.1", "::1", "localhost"}:
    sys.stderr.write(f'[Security Error] Refusing non-loopback bind host "{raw_host}". Companion server must bind to loopback only.\n')
    sys.exit(1)
HOST = raw_host

WORKSPACE_DIR = os.path.dirname(os.path.abspath(__file__))
VERSION_FILE = os.path.join(WORKSPACE_DIR, "VERSION")
APP_VERSION = os.environ.get("QUING_VERSION") or (
    open(VERSION_FILE, "r", encoding="utf-8").read().strip() if os.path.exists(VERSION_FILE) else "dev"
)

_env_token = os.environ.get("QUING_API_TOKEN", "").strip()
API_TOKEN = _env_token if re.fullmatch(r"[A-Za-z0-9_-]{32,128}", _env_token) else secrets.token_hex(32)

MAX_PAYLOAD_SIZE = 512 * 1024  # 512 KB
MAX_OUTPUT_BUFFER = 512 * 1024  # 512 KB
MAX_CONCURRENT_RUNS = 4
RUN_SEMAPHORE = threading.BoundedSemaphore(MAX_CONCURRENT_RUNS)


class CompanionHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def validate_cpp_source_for_compile(code):
    unfolded = re.sub(r"\\\r?\n", " ", str(code or ""))
    if re.search(r"(?:^|\n)\s*#\s*(?:embed|include_next|import)\b", unfolded, re.IGNORECASE):
        return "Blocked unsafe preprocessor directive (#embed, #include_next, or #import is not permitted)."
    if re.search(r"\.incbin\b", unfolded, re.IGNORECASE):
        return "Blocked unsafe inline assembly directive (.incbin is not permitted)."
    for match in re.finditer(r"(?:^|\n)\s*#\s*include\b([^\n]*)", unfolded):
        arg = re.sub(r"/\*[\s\S]*?\*/", "", match.group(1))
        arg = re.sub(r"//.*$", "", arg).strip()
        if not re.match(r"^<[A-Za-z0-9_+.-]+>$", arg):
            display_arg = arg or "(empty)"
            return (
                f'Blocked unsafe #include directive: "{display_arg}". '
                "Only standard <header> includes without path separators or quotes are permitted."
            )
    return None


def sanitize_compiler_diagnostics(text, src_path, temp_dir):
    out = str(text or "")
    if src_path:
        out = out.replace(src_path, "main.cpp")
    if temp_dir:
        out = out.replace(temp_dir, ".")
    if len(out) > MAX_OUTPUT_BUFFER:
        out = out[:MAX_OUTPUT_BUFFER] + "\n[Diagnostics truncated: maximum 512KB buffer reached]"
    return out.strip()


def terminate_process_tree(proc):
    if proc is None or proc.pid is None:
        return
    if sys.platform == "win32":
        try:
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=3,
                check=False,
            )
        except Exception:
            pass
    else:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except Exception:
            pass
    try:
        proc.kill()
    except Exception:
        pass


def run_process_with_limits(cmd, stdin_text=None, timeout_sec=8, max_bytes=MAX_OUTPUT_BUFFER):
    popen_kwargs = {
        "stdin": subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
    }
    if sys.platform == "win32":
        popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    else:
        popen_kwargs["start_new_session"] = True

    proc = subprocess.Popen(cmd, **popen_kwargs)

    stdout_chunks = []
    stderr_chunks = []
    state = {"total_bytes": 0, "truncated": False, "timed_out": False}
    lock = threading.Lock()

    def read_stream(stream, target_list):
        try:
            while True:
                chunk = stream.read(4096)
                if not chunk:
                    break
                with lock:
                    remaining = max_bytes - state["total_bytes"]
                    if remaining > 0:
                        slice_bytes = chunk[:remaining]
                        target_list.append(slice_bytes)
                        state["total_bytes"] += len(slice_bytes)
                    if state["total_bytes"] >= max_bytes and not state["truncated"]:
                        state["truncated"] = True
                        terminate_process_tree(proc)
                        break
        except Exception:
            pass
        finally:
            try:
                stream.close()
            except Exception:
                pass

    t_out = threading.Thread(target=read_stream, args=(proc.stdout, stdout_chunks), daemon=True)
    t_err = threading.Thread(target=read_stream, args=(proc.stderr, stderr_chunks), daemon=True)
    t_out.start()
    t_err.start()

    if stdin_text is not None and proc.stdin is not None:
        try:
            formatted = stdin_text if stdin_text.endswith("\n") or stdin_text == "" else stdin_text + "\n"
            proc.stdin.write(formatted.encode("utf-8"))
            proc.stdin.flush()
        except Exception:
            pass
        finally:
            try:
                proc.stdin.close()
            except Exception:
                pass

    def on_timeout():
        with lock:
            state["timed_out"] = True
        terminate_process_tree(proc)

    timer = threading.Timer(timeout_sec, on_timeout)
    timer.daemon = True
    timer.start()
    try:
        exit_code = proc.wait()
    finally:
        timer.cancel()

    t_out.join(timeout=1.0)
    t_err.join(timeout=1.0)

    stdout_str = b"".join(stdout_chunks).decode("utf-8", errors="replace")
    stderr_str = b"".join(stderr_chunks).decode("utf-8", errors="replace")
    return exit_code, stdout_str, stderr_str, state["timed_out"], state["truncated"]

def normalize_fs_path(p):
    abs_p = os.path.abspath(p)
    return abs_p.lower() if os.name == "nt" else abs_p

def is_path_inside_base(candidate_path, base_path):
    norm_cand = normalize_fs_path(candidate_path)
    norm_base = normalize_fs_path(base_path)
    return norm_cand == norm_base or norm_cand.startswith(norm_base + os.sep)

def is_reparse_or_symlink(p):
    try:
        st = os.lstat(p)
    except OSError:
        return False
    if stat.S_ISLNK(st.st_mode):
        return True
    file_attrs = getattr(st, "st_file_attributes", 0)
    reparse_flag = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
    return bool(file_attrs & reparse_flag)

def has_reparse_or_symlink_ancestor(path):
    current = os.path.abspath(path)
    while True:
        if os.path.exists(current) and is_reparse_or_symlink(current):
            return True
        parent = os.path.dirname(current)
        if not parent or parent == current:
            break
        current = parent
    return False

def get_trusted_workspace_root():
    configured = os.environ.get("QUING_WORKSPACE_ROOT", "").strip()
    root_candidate = os.path.abspath(configured) if configured else os.path.join(os.path.expanduser("~"), "cpp_projects")
    os.makedirs(root_candidate, exist_ok=True)
    if has_reparse_or_symlink_ancestor(root_candidate) or not os.path.isdir(root_candidate):
        raise RuntimeError("Trusted workspace root cannot traverse symbolic links or junctions.")
    return os.path.realpath(root_candidate)

TRUSTED_WORKSPACE_ROOT = get_trusted_workspace_root()

def resolve_safe_workspace_target(requested_root, raw_file_name):
    if not isinstance(raw_file_name, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.(?:cpp|h|hpp)", raw_file_name):
        return (400, None, "Invalid filename: only safe .cpp, .h, or .hpp filenames are permitted.")

    if not requested_root:
        resolved_dir = TRUSTED_WORKSPACE_ROOT
    else:
        if not isinstance(requested_root, str) or re.search(r"[\x00-\x1f\"'`;|&$<>?*]", requested_root):
            return (400, None, "Invalid workspace path: disallowed characters.")
        resolved_dir = os.path.abspath(requested_root) if os.path.isabs(requested_root) else os.path.abspath(os.path.join(TRUSTED_WORKSPACE_ROOT, requested_root))
        if not is_path_inside_base(resolved_dir, TRUSTED_WORKSPACE_ROOT):
            return (403, None, "Forbidden: Workspace path must reside inside the authorized projects root (set QUING_WORKSPACE_ROOT to change it).")

    rel_dir = os.path.relpath(resolved_dir, TRUSTED_WORKSPACE_ROOT)
    segments = [] if rel_dir == "." else [s for s in rel_dir.split(os.sep) if s]
    cursor = TRUSTED_WORKSPACE_ROOT
    for seg in segments:
        if seg in (".", ".."):
            return (400, None, "Invalid workspace path segment.")
        cursor = os.path.join(cursor, seg)
        if os.path.lexists(cursor):
            if is_reparse_or_symlink(cursor) or not os.path.isdir(cursor):
                return (403, None, "Forbidden: Symbolic links and non-directory workspace segments are not allowed.")
            real_cursor = os.path.realpath(cursor)
            if not is_path_inside_base(real_cursor, TRUSTED_WORKSPACE_ROOT) or normalize_fs_path(real_cursor) != normalize_fs_path(cursor):
                return (403, None, "Forbidden: Workspace directory resolves outside the authorized root.")

    os.makedirs(resolved_dir, exist_ok=True)
    real_dir = os.path.realpath(resolved_dir)
    if not is_path_inside_base(real_dir, TRUSTED_WORKSPACE_ROOT):
        return (403, None, "Forbidden: Resolved workspace directory is outside the authorized root.")

    return (200, os.path.join(real_dir, raw_file_name), None)

REAL_WORKSPACE_DIR = os.path.realpath(WORKSPACE_DIR)
ALLOWED_ROOT_ASSETS = {"index.html", "style.css", "app.js", "lessons.js", "simulator.js"}
PY_MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".ttf": "font/ttf",
    ".ttc": "font/collection",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".otf": "font/otf"
}

def is_allowed_static_rel_path(rel_posix):
    if not rel_posix or "\\" in rel_posix or "\x00" in rel_posix:
        return False
    parts = rel_posix.split("/")
    if any((not seg or seg in (".", "..") or seg.startswith(".")) for seg in parts):
        return False
    if len(parts) == 1:
        return parts[0] in ALLOWED_ROOT_ASSETS
    if parts[0] == "src":
        return os.path.splitext(rel_posix)[1].lower() == ".js"
    if parts[0] == "fonts":
        return os.path.splitext(rel_posix)[1].lower() in (".ttf", ".ttc", ".woff", ".woff2", ".otf")
    return False

def resolve_safe_static_file(raw_req_path):
    decoded = unquote(raw_req_path)
    if decoded == "/":
        decoded = "/index.html"
    if not decoded.startswith("/") or "\\" in decoded or "\x00" in decoded:
        return (403, None, None, b"Forbidden")
    rel_posix = decoded[1:]
    if not is_allowed_static_rel_path(rel_posix):
        return (403, None, None, b"Forbidden")

    segments = rel_posix.split("/")
    cursor = REAL_WORKSPACE_DIR
    for idx, seg in enumerate(segments):
        cursor = os.path.join(cursor, seg)
        if not os.path.lexists(cursor):
            return (404, None, None, b"Not Found")
        if is_reparse_or_symlink(cursor):
            return (403, None, None, b"Forbidden")
        if idx < len(segments) - 1 and not os.path.isdir(cursor):
            return (404, None, None, b"Not Found")
        if idx == len(segments) - 1 and not os.path.isfile(cursor):
            return (403, None, None, b"Forbidden")

    real_target = os.path.realpath(cursor)
    expected_target = os.path.join(REAL_WORKSPACE_DIR, *segments)
    if not is_path_inside_base(real_target, REAL_WORKSPACE_DIR) or normalize_fs_path(real_target) != normalize_fs_path(expected_target):
        return (403, None, None, b"Forbidden")

    return (200, real_target, rel_posix, None)

def detect_vscode():
    if os.name == "nt":
        candidates = [
            os.path.join(os.environ.get("LOCALAPPDATA", ""), "Programs", "Microsoft VS Code", "Code.exe"),
            os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), "Microsoft VS Code", "Code.exe"),
            os.path.join(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"), "Microsoft VS Code", "Code.exe")
        ]
        for exe in candidates:
            if exe and os.path.isfile(exe):
                return {"installed": True, "exePath": exe, "version": "Installed (Local)"}
        which_code = shutil.which("code")
        if which_code:
            maybe_exe = os.path.abspath(os.path.join(os.path.dirname(which_code), "..", "Code.exe"))
            if os.path.isfile(maybe_exe):
                return {"installed": True, "exePath": maybe_exe, "version": "Installed"}
            if which_code.lower().endswith(".exe") and os.path.isfile(which_code):
                return {"installed": True, "exePath": which_code, "version": "Installed"}
        return {"installed": False, "exePath": None, "version": None}

    which_code = shutil.which("code")
    if which_code:
        return {"installed": True, "exePath": which_code, "version": "Installed"}
    return {"installed": False, "exePath": None, "version": None}

_runtime_token_file = None

def write_runtime_token_file(port):
    global _runtime_token_file
    if os.name != "nt":
        return
    local_app_data = os.environ.get("LOCALAPPDATA")
    if not local_app_data:
        return
    try:
        target_dir = os.path.join(local_app_data, "Quing", "C++ Core")
        os.makedirs(target_dir, exist_ok=True)
        if os.path.islink(target_dir):
            return
        _runtime_token_file = os.path.join(target_dir, f"runtime-{port}.json")
        with open(_runtime_token_file, "w", encoding="utf-8") as f:
            json.dump({"port": port, "token": API_TOKEN, "pid": os.getpid()}, f)
    except Exception:
        pass

def cleanup_runtime_token_file():
    if _runtime_token_file and os.path.exists(_runtime_token_file):
        try:
            os.unlink(_runtime_token_file)
        except Exception:
            pass

atexit.register(cleanup_runtime_token_file)

def is_loopback_remote_address(addr):
    return addr in ("127.0.0.1", "::1", "::ffff:127.0.0.1")

def is_loopback_host(host_header):
    if not host_header:
        return False
    trimmed = host_header.strip().lower()
    m6 = re.fullmatch(r"\[::1\](?::(\d{1,5}))?", trimmed)
    if m6:
        port_part = m6.group(1)
        return int(port_part) == BOUND_PORT if port_part else BOUND_PORT == 80
    m4 = re.fullmatch(r"(localhost|127\.0\.0\.1)(?::(\d{1,5}))?", trimmed)
    if not m4:
        return False
    port_part = m4.group(2)
    return int(port_part) == BOUND_PORT if port_part else BOUND_PORT == 80

def is_allowed_loopback_origin(origin_header):
    if not origin_header or origin_header == "null":
        return False
    try:
        parsed = urlparse(origin_header)
        hostname = (parsed.hostname or "").lower()
        is_loopback = hostname in ("localhost", "127.0.0.1", "::1", "[::1]")
        if not is_loopback or parsed.scheme not in ("http", "https"):
            return False
        effective_port = str(parsed.port) if parsed.port else ("80" if parsed.scheme == "http" else "443")
        return effective_port == str(BOUND_PORT)
    except Exception:
        return False

def is_authorized_token(headers):
    provided = headers.get("X-Quing-Token") or ""
    if not provided:
        return False
    return hmac.compare_digest(provided, API_TOKEN)

def detect_compiler():
    candidate_cmds = []
    # 1. Local portable toolchain (zero install)
    local_candidates = [
        os.path.join(WORKSPACE_DIR, "toolchain", "w64devkit", "bin", "g++.exe"),
        os.path.join(WORKSPACE_DIR, "toolchain", "bin", "g++.exe"),
        os.path.join(WORKSPACE_DIR, "w64devkit", "bin", "g++.exe")
    ]
    for p in local_candidates:
        if os.path.exists(p):
            candidate_cmds.append(p)

    candidate_cmds.extend(["g++", "clang++"])
    # Check standard Windows paths if not on PATH
    if os.name == "nt":
        candidate_cmds.extend([
            r"C:\Program Files\LLVM\bin\clang++.exe",
            os.path.join(os.environ.get("LOCALAPPDATA", ""), "Programs", "LLVM", "bin", "clang++.exe"),
            r"C:\msys64\ucrt64\bin\g++.exe",
            r"C:\msys64\mingw64\bin\g++.exe",
            r"C:\MinGW\bin\g++.exe"
        ])

    for cmd in candidate_cmds:
        found_target = None
        if os.path.isabs(cmd) and os.path.exists(cmd):
            found_target = cmd
        elif shutil.which(cmd):
            found_target = cmd

        if found_target:
            try:
                res = subprocess.run([found_target, "--version"], capture_output=True, text=True, timeout=3)
                if res.returncode == 0:
                    version_line = res.stdout.strip().splitlines()[0]
                    is_portable = any(os.path.abspath(found_target) == os.path.abspath(lc) for lc in local_candidates)
                    if is_portable:
                        display = "Portable GCC"
                    elif "clang" in os.path.basename(found_target).lower():
                        display = "System clang++" if found_target == "clang++" else "LLVM Clang++"
                    else:
                        display = "System g++" if found_target == "g++" else "MinGW-w64 GCC"
                    return {"cmd": found_target, "display": display, "version": version_line, "isPortable": is_portable}
            except Exception:
                pass
    return None

class CompanionHandler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        try:
            self.request.settimeout(15.0)
        except Exception:
            pass

    def send_security_headers(self, is_html=False):
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        if is_html:
            self.send_header(
                "Content-Security-Policy",
                "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://rsms.me https://fonts.googleapis.com; font-src 'self' https://rsms.me https://fonts.gstatic.com data:; img-src 'self' https://cdn.thekzbn.name.ng data:; connect-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*; frame-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
            )

    def check_security(self):
        # 0. Verify actual TCP peer is loopback
        client_ip = self.client_address[0] if self.client_address else ""
        if not is_loopback_remote_address(client_ip):
            self.send_response(403)
            self.send_header("Content-Type", "application/json")
            self.send_security_headers(False)
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            self.wfile.write(json.dumps({"success": False, "error": "Forbidden: Non-loopback client address rejected."}).encode("utf-8"))
            return False

        # 1. Host Header Validation
        host = self.headers.get("Host", "")
        if not is_loopback_host(host):
            self.send_response(400)
            self.send_header("Content-Type", "application/json")
            self.send_security_headers(False)
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            self.wfile.write(json.dumps({"success": False, "error": "Bad Request: Invalid or foreign Host header."}).encode("utf-8"))
            return False

        # 2. Origin Validation
        origin = self.headers.get("Origin")
        if origin and not is_allowed_loopback_origin(origin):
            self.send_response(403)
            self.send_header("Content-Type", "application/json")
            self.send_security_headers(False)
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            self.wfile.write(json.dumps({"success": False, "error": "Forbidden: Cross-origin request denied."}).encode("utf-8"))
            return False

        return True

    def require_auth(self):
        if not is_authorized_token(self.headers):
            self.send_json(401, {"success": False, "error": "Unauthorized: Missing or invalid companion server token."})
            return False
        return True

    def send_json(self, status_code, data, extra_headers=None):
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json")
        self.send_security_headers(False)
        origin = self.headers.get("Origin")
        if origin and is_allowed_loopback_origin(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(json.dumps(data).encode("utf-8"))

    def do_OPTIONS(self):
        if not self.check_security():
            return
        origin = self.headers.get("Origin")
        self.send_response(200)
        if origin and is_allowed_loopback_origin(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Quing-Token, X-Quing-Challenge")
        self.end_headers()

    def do_GET(self):
        if not self.check_security():
            return

        req_path = self.path.split("?")[0]
        if req_path == "/api/status":
            extra = {}
            challenge = self.headers.get("X-Quing-Challenge", "")
            if re.fullmatch(r"[A-Za-z0-9_-]{8,128}", challenge):
                extra["X-Quing-Proof"] = hmac.new(API_TOKEN.encode("utf-8"), challenge.encode("utf-8"), hashlib.sha256).hexdigest()
            self.send_json(200, {
                "online": True,
                "appVersion": APP_VERSION
            }, extra_headers=extra)
            return

        if req_path == "/api/system-status":
            if not self.require_auth():
                return
            compiler_info = detect_compiler()
            vscode_info = detect_vscode()
            self.send_json(200, {
                "server": {"online": True, "port": BOUND_PORT},
                "compiler": {
                    "display": compiler_info["display"],
                    "version": compiler_info["version"],
                    "isPortable": compiler_info["isPortable"]
                } if compiler_info else None,
                "vscode": {
                    "installed": vscode_info["installed"],
                    "version": vscode_info["version"]
                },
                "winget": False
            })
            return

        # Static file serving with explicit public-asset allowlist and symlink-free containment
        status_code, safe_path, rel_posix, err_body = resolve_safe_static_file(req_path)
        if status_code != 200:
            self.send_response(status_code)
            self.send_header("Content-Type", "text/plain")
            self.send_security_headers(False)
            self.end_headers()
            self.wfile.write(err_body)
            return

        ext = os.path.splitext(safe_path)[1].lower()
        content_type = PY_MIME_TYPES.get(ext, "application/octet-stream")
        is_html = rel_posix == "index.html"

        if is_html:
            with open(safe_path, "r", encoding="utf-8") as f:
                html = f.read()
            body = re.sub(
                r'<meta\s+name=["\']quing-api-token["\']\s+content=["\'][^"\']*["\']\s*>',
                f'<meta name="quing-api-token" content="{API_TOKEN}">',
                html,
                count=1,
                flags=re.IGNORECASE
            ).encode("utf-8")
        else:
            with open(safe_path, "rb") as f:
                body = f.read()

        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_security_headers(is_html)
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        self.end_headers()
        self.wfile.write(body)
        return

    def do_POST(self):
        if not self.check_security():
            return

        req_path = self.path.split("?")[0]

        # Graceful shutdown endpoint (Authenticated)
        if req_path == "/api/shutdown":
            if not self.require_auth():
                return
            self.send_json(200, {"success": True, "message": "Companion server shutting down."})
            cleanup_runtime_token_file()
            def delayed_shutdown():
                time.sleep(0.25)
                os._exit(0)
            threading.Thread(target=delayed_shutdown, daemon=True).start()
            return

        if not self.require_auth():
            return

        raw_length = (self.headers.get("Content-Length") or "0").strip()
        if not raw_length.isdigit():
            self.send_response(400)
            self.send_header("Content-Type", "application/json")
            self.send_security_headers(False)
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            self.wfile.write(json.dumps({"success": False, "error": "Invalid Content-Length header."}).encode("utf-8"))
            return
        content_length = int(raw_length)
        if content_length < 0:
            self.send_json(400, {"success": False, "error": "Negative Content-Length is not permitted."})
            return
        if content_length > MAX_PAYLOAD_SIZE:
            self.send_response(413)
            self.send_header("Content-Type", "application/json")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            self.wfile.write(json.dumps({"success": False, "error": "Payload exceeds 512KB limit."}).encode("utf-8"))
            return

        post_body = self.rfile.read(content_length)

        if req_path == "/api/run-cpp":
            try:
                data = json.loads(post_body.decode("utf-8"))
                code = data.get("code", "")
                stdin_data = data.get("stdin", "")

                if not code.strip():
                    self.send_json(400, {"success": False, "error": "No C++ code provided."})
                    return

                unsafe_reason = validate_cpp_source_for_compile(code)
                if unsafe_reason:
                    self.send_json(200, {
                        "success": False,
                        "compilerFound": True,
                        "compiled": False,
                        "compiler": "security-policy",
                        "output": unsafe_reason,
                        "exitCode": 1
                    })
                    return

                if not RUN_SEMAPHORE.acquire(blocking=False):
                    self.send_json(429, {"success": False, "error": "Server busy: too many concurrent compilation/execution jobs."})
                    return
                try:
                    compiler_info = detect_compiler()
                    if not compiler_info:
                        self.send_json(200, {
                            "success": False,
                            "compilerFound": False,
                            "error": "No C++ compiler (g++ or clang++) detected on system PATH.\nPlease install MinGW-w64 or Clang to compile and run natively on this machine."
                        })
                        return

                    compiler = compiler_info["cmd"]
                    with tempfile.TemporaryDirectory() as tmpdir:
                        src_path = os.path.join(tmpdir, "main.cpp")
                        exe_name = "main.exe" if sys.platform == "win32" else "main.out"
                        exe_path = os.path.join(tmpdir, exe_name)

                        with open(src_path, "w", encoding="utf-8") as f:
                            f.write(code)

                        # Compile with process-tree timeout and incremental diagnostic cap
                        compile_cmd = [compiler, "-std=c++17", "-Wall", "-O2", src_path, "-o", exe_path]
                        comp_code, comp_out, comp_err, comp_timed_out, _ = run_process_with_limits(
                            compile_cmd, stdin_text=None, timeout_sec=15, max_bytes=MAX_OUTPUT_BUFFER
                        )
                        if comp_timed_out:
                            self.send_json(200, {
                                "success": False,
                                "compilerFound": True,
                                "compiled": False,
                                "compiler": compiler_info["display"],
                                "compilerVersion": compiler_info["version"],
                                "output": "Compilation timed out after 15 seconds.",
                                "exitCode": 124
                            })
                            return

                        if comp_code != 0:
                            err_out = sanitize_compiler_diagnostics(comp_err or comp_out or "Compilation failed", src_path, tmpdir)
                            self.send_json(200, {
                                "success": False,
                                "compilerFound": True,
                                "compiled": False,
                                "compiler": compiler_info["display"],
                                "compilerVersion": compiler_info["version"],
                                "output": err_out,
                                "exitCode": comp_code
                            })
                            return

                        # Run binary with process-tree timeout and incremental output cap
                        exec_start = time.time()
                        run_code, run_out, run_err, timed_out, truncated = run_process_with_limits(
                            [exe_path], stdin_text=stdin_data, timeout_sec=8, max_bytes=MAX_OUTPUT_BUFFER
                        )
                        duration_ms = round((time.time() - exec_start) * 1000)
                        combined_output = run_out or ""
                        if run_err:
                            if combined_output and not combined_output.endswith("\n"):
                                combined_output += "\n"
                            combined_output += run_err
                        if truncated:
                            combined_output += "\n[Output truncated: maximum 512KB buffer reached]"
                        if timed_out:
                            combined_output += "\n[Execution terminated: Process timed out after 8 seconds (check for infinite loops)]."

                        self.send_json(200, {
                            "success": (not timed_out) and (run_code == 0),
                            "compilerFound": True,
                            "compiled": True,
                            "compiler": compiler_info["display"],
                            "compilerVersion": compiler_info["version"],
                            "output": combined_output,
                            "exitCode": 124 if timed_out else (run_code or 0),
                            "durationMs": duration_ms
                        })
                finally:
                    RUN_SEMAPHORE.release()
                return
            except Exception as e:
                import traceback
                traceback.print_exc()
                self.send_json(500, {"success": False, "error": str(e)})
                return

        if req_path == "/api/open-vscode":
            try:
                data = json.loads(post_body.decode("utf-8"))
                root_dir = (data.get("rootDir") or "").strip() if isinstance(data.get("rootDir"), str) else ""
                raw_file_name = (data.get("fileName") or "main.cpp").strip() if isinstance(data.get("fileName"), str) else ""
                code_content = data.get("code", "") if isinstance(data.get("code"), str) else ""
                overwrite = data.get("overwrite") is True

                status_code, target_path, err_msg = resolve_safe_workspace_target(root_dir, raw_file_name)
                if status_code != 200:
                    self.send_json(status_code, {"success": False, "error": err_msg})
                    return

                if os.path.lexists(target_path):
                    if is_reparse_or_symlink(target_path) or not os.path.isfile(target_path):
                        self.send_json(403, {"success": False, "error": "Forbidden: Target path is not a regular file."})
                        return
                    if not overwrite:
                        self.send_json(409, {
                            "success": False,
                            "exists": True,
                            "targetPath": target_path,
                            "error": "File already exists. Confirm overwrite before replacing."
                        })
                        return

                if overwrite:
                    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
                else:
                    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
                try:
                    fd = os.open(target_path, flags, 0o644)
                    with os.fdopen(fd, "w", encoding="utf-8") as f:
                        f.write(code_content)
                except FileExistsError:
                    self.send_json(409, {
                        "success": False,
                        "exists": True,
                        "targetPath": target_path,
                        "error": "File already exists. Confirm overwrite before replacing."
                    })
                    return

                vscode_launched = False
                vscode_info = detect_vscode()
                if vscode_info.get("installed") and vscode_info.get("exePath"):
                    try:
                        subprocess.Popen(
                            [vscode_info["exePath"], target_path],
                            shell=False,
                            stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL
                        )
                        vscode_launched = True
                    except Exception:
                        vscode_launched = False

                self.send_json(200, {
                    "success": True,
                    "targetPath": target_path,
                    "vscodeLaunched": vscode_launched,
                    "message": (
                        f"Saved to {target_path} and opened in VS Code."
                        if vscode_launched
                        else f"Saved to {target_path}, but VS Code could not be launched automatically."
                    )
                })
                return
            except Exception as e:
                import traceback
                traceback.print_exc()
                self.send_json(500, {"success": False, "error": str(e)})
                return

        self.send_response(404)
        self.end_headers()

def run():
    global BOUND_PORT
    server_address = (HOST, PORT)
    httpd = CompanionHTTPServer(server_address, CompanionHandler)
    BOUND_PORT = httpd.server_address[1]
    write_runtime_token_file(BOUND_PORT)
    print("===========================================================")
    print(" C++ Learning Platform Companion Server running at:")
    print(f" http://{HOST}:{BOUND_PORT}")
    print(f" QUING_READY port={BOUND_PORT}")
    print(" Real native C++ compilation (g++/clang++) & VS Code active.")
    print(f" Bound securely to loopback ({HOST}).")
    print(" Press Ctrl+C to stop.")
    print("===========================================================")
    sys.stdout.flush()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping companion server.")
        cleanup_runtime_token_file()
        sys.exit(0)

if __name__ == "__main__":
    run()
