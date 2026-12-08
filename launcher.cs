using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace Quing.Learn
{
    static class Program
    {
        [STAThread]
        static void Main()
        {
            string baseDir;
            try
            {
                baseDir = EnsureEmbeddedAppFiles();
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "Quing C++ Core could not prepare its built-in app files.\n\n" + ex.Message,
                    "Quing learn — C++ Core",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return;
            }

            string serverScript = Path.Combine(baseDir, "dev_server.js");
            string nodeExe = Path.Combine(baseDir, "node.exe");
            Version appVersion = Assembly.GetExecutingAssembly().GetName().Version;
            string versionText = appVersion != null ? appVersion.ToString() : "0.0.0.0";
            string apiToken = GenerateSecureToken(32);

            ProcessStartInfo serverPsi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = "\"" + serverScript + "\"",
                WorkingDirectory = baseDir,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden
            };
            serverPsi.EnvironmentVariables["QUING_PORT"] = "0";
            serverPsi.EnvironmentVariables["QUING_HOST"] = "127.0.0.1";
            serverPsi.EnvironmentVariables["QUING_VERSION"] = versionText;
            serverPsi.EnvironmentVariables["QUING_API_TOKEN"] = apiToken;

            Process serverProc = null;
            int serverPort = 0;
            try
            {
                serverProc = Process.Start(serverPsi);
                if (serverProc == null)
                {
                    throw new InvalidOperationException("Failed to spawn companion server process.");
                }
                serverPort = WaitForBoundPort(serverProc, 6000);
            }
            catch (Exception ex)
            {
                try { if (serverProc != null && !serverProc.HasExited) serverProc.Kill(); } catch {}
                MessageBox.Show(
                    "Unable to launch the built-in companion server.\n\nError: " + ex.Message,
                    "Quing learn — Companion Server",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return;
            }

            string serverUrl = "http://127.0.0.1:" + serverPort;
            bool serverReady = false;
            for (int i = 0; i < 20; i++)
            {
                if (VerifyServerProof(serverUrl + "/api/status", apiToken, versionText))
                {
                    serverReady = true;
                    break;
                }
                Thread.Sleep(150);
            }

            if (!serverReady)
            {
                try { if (!serverProc.HasExited) serverProc.Kill(); } catch {}
                MessageBox.Show(
                    "Companion server failed cryptographic identity verification.",
                    "Quing learn — Security Error",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return;
            }

            // 2. Locate any available Chromium browser for native standalone App Mode
            string appBrowserPath = FindChromiumBrowser();
            bool launchedAppMode = false;

            if (!string.IsNullOrEmpty(appBrowserPath))
            {
                ProcessStartInfo appPsi = new ProcessStartInfo
                {
                    FileName = appBrowserPath,
                    Arguments = "--app=\"" + serverUrl + "/?app=1&apiPort=" + serverPort + "\" --window-size=1280,820",
                    UseShellExecute = false
                };
                try
                {
                    Process.Start(appPsi);
                    launchedAppMode = true;
                }
                catch {}
            }

            // 3. If no Chromium browser, launch Zen Browser in dedicated new window
            if (!launchedAppMode)
            {
                string zenPath = @"C:\Program Files\Zen Browser\zen.exe";
                if (File.Exists(zenPath))
                {
                    try
                    {
                        Process.Start(new ProcessStartInfo
                        {
                            FileName = zenPath,
                            Arguments = "-new-window \"" + serverUrl + "/?app=1&apiPort=" + serverPort + "\"",
                            UseShellExecute = false
                        });
                        launchedAppMode = true;
                    }
                    catch {}
                }
            }

            // 4. Final fallback to default browser
            if (!launchedAppMode)
            {
                try
                {
                    Process.Start(new ProcessStartInfo(serverUrl + "/?app=1&apiPort=" + serverPort) { UseShellExecute = true });
                }
                catch (Exception ex)
                {
                    MessageBox.Show(
                        "Unable to open browser:\n" + ex.Message,
                        "Quing learn",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                }
            }
        }

        static string EnsureEmbeddedAppFiles()
        {
            Assembly assembly = Assembly.GetExecutingAssembly();
            Version version = assembly.GetName().Version;
            string versionText = version != null ? version.ToString() : "0.0.0.0";
            string localQuingRoot = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Quing"
            );
            string localAppRoot = Path.Combine(localQuingRoot, "C++ Core");
            string appDir = Path.Combine(localAppRoot, versionText);
            string marker = Path.Combine(appDir, ".payload-ready");
            string[] resources = new string[]
            {
                "payload.index.html",
                "payload.style.css",
                "payload.app.js",
                "payload.lessons.js",
                "payload.simulator.js",
                "payload.src.core.bootstrap.js",
                "payload.src.core.storage.js",
                "payload.src.core.theme.js",
                "payload.src.compiler.native-runner.js",
                "payload.src.compiler.toolchain.js",
                "payload.src.ui.terminal.js",
                "payload.src.ui.editor.js",
                "payload.src.ui.drills.js",
                "payload.src.ui.dialogs.js",
                "payload.src.ui.navigation.js",
                "payload.dev_server.js",
                "payload.node.exe",
                "payload.fonts.InterVariable.ttf",
                "payload.fonts.InterVariable-Italic.ttf",
                "payload.fonts.Inter.ttc",
                "payload.fonts.JetBrainsMono-VariableFont_wght.ttf",
                "payload.fonts.JetBrainsMono-Italic-VariableFont_wght.ttf"
            };
            string[] relativePaths = new string[]
            {
                "index.html",
                "style.css",
                "app.js",
                "lessons.js",
                "simulator.js",
                "src/core/bootstrap.js",
                "src/core/storage.js",
                "src/core/theme.js",
                "src/compiler/native-runner.js",
                "src/compiler/toolchain.js",
                "src/ui/terminal.js",
                "src/ui/editor.js",
                "src/ui/drills.js",
                "src/ui/dialogs.js",
                "src/ui/navigation.js",
                "dev_server.js",
                "node.exe",
                "fonts/InterVariable.ttf",
                "fonts/InterVariable-Italic.ttf",
                "fonts/Inter.ttc",
                "fonts/JetBrainsMono-VariableFont_wght.ttf",
                "fonts/JetBrainsMono-Italic-VariableFont_wght.ttf"
            };

            EnsureNoReparsePoint(localQuingRoot);
            EnsureNoReparsePoint(localAppRoot);
            EnsureNoReparsePoint(appDir);
            Directory.CreateDirectory(appDir);
            EnsureNoReparsePoint(appDir);

            for (int i = 0; i < resources.Length; i++)
            {
                string resourceName = resources[i];
                string destination = Path.Combine(appDir, relativePaths[i].Replace('/', Path.DirectorySeparatorChar));
                string destinationDirectory = Path.GetDirectoryName(destination);
                if (!String.IsNullOrEmpty(destinationDirectory))
                {
                    EnsureNoReparsePoint(destinationDirectory);
                    Directory.CreateDirectory(destinationDirectory);
                    EnsureNoReparsePoint(destinationDirectory);
                }

                byte[] expectedBytes;
                using (Stream source = assembly.GetManifestResourceStream(resourceName))
                {
                    if (source == null)
                    {
                        throw new FileNotFoundException("Embedded app resource is missing: " + resourceName);
                    }
                    using (MemoryStream ms = new MemoryStream())
                    {
                        source.CopyTo(ms);
                        expectedBytes = ms.ToArray();
                    }
                }

                string expectedHash = ComputeSha256Hex(expectedBytes);
                bool validOnDisk = false;
                if (File.Exists(destination))
                {
                    FileAttributes attrs = File.GetAttributes(destination);
                    if ((attrs & FileAttributes.ReparsePoint) != 0)
                    {
                        throw new IOException("Refusing to use reparse point at: " + destination);
                    }
                    string actualHash = ComputeFileSha256Hex(destination);
                    if (String.Equals(actualHash, expectedHash, StringComparison.OrdinalIgnoreCase))
                    {
                        validOnDisk = true;
                    }
                }

                if (!validOnDisk)
                {
                    File.WriteAllBytes(destination, expectedBytes);
                }
            }
            File.WriteAllText(marker, versionText);

            return appDir;
        }

        static void EnsureNoReparsePoint(string path)
        {
            if (String.IsNullOrEmpty(path)) return;
            if (Directory.Exists(path) || File.Exists(path))
            {
                FileAttributes attrs = File.GetAttributes(path);
                if ((attrs & FileAttributes.ReparsePoint) != 0)
                {
                    throw new IOException("Refusing to extract through reparse point: " + path);
                }
            }
        }

        static string ComputeSha256Hex(byte[] data)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(data);
                StringBuilder sb = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++) sb.Append(hash[i].ToString("x2"));
                return sb.ToString();
            }
        }

        static string ComputeFileSha256Hex(string filePath)
        {
            using (FileStream fs = File.OpenRead(filePath))
            using (SHA256 sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(fs);
                StringBuilder sb = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++) sb.Append(hash[i].ToString("x2"));
                return sb.ToString();
            }
        }

        static string FindChromiumBrowser()
        {
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string progFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string progFilesX86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);

            // Candidate Chromium paths (including Vivaldi, Helium, Chrome, Brave, Edge)
            string[] candidates = new string[]
            {

                // Helium Chrome
                Path.Combine(localAppData, @"imput\Helium\Application\chrome.exe"),

                // Vivaldi
                Path.Combine(localAppData, @"Vivaldi\Application\vivaldi.exe"),
                Path.Combine(progFiles, @"Vivaldi\Application\vivaldi.exe"),

                // Google Chrome
                Path.Combine(progFiles, @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(progFilesX86, @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(localAppData, @"Google\Chrome\Application\chrome.exe"),

                // Brave
                Path.Combine(progFiles, @"BraveSoftware\Brave-Browser\Application\brave.exe"),
                Path.Combine(localAppData, @"BraveSoftware\Brave-Browser\Application\brave.exe"),

                // Microsoft Edge
                Path.Combine(progFilesX86, @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(progFiles, @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(localAppData, @"Microsoft\Edge\Application\msedge.exe")
            };

            foreach (string path in candidates)
            {
                if (File.Exists(path))
                {
                    return path;
                }
            }

            // Check Windows Registry App Paths
            string[] regKeys = new string[] { "chrome.exe", "vivaldi.exe", "brave.exe", "msedge.exe" };
            foreach (string name in regKeys)
            {
                string path = GetRegistryAppPath(name);
                if (!string.IsNullOrEmpty(path) && File.Exists(path))
                {
                    return path;
                }
            }

            return null;
        }

        static string GetRegistryAppPath(string appName)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\App Paths\" + appName))
                {
                    if (key != null)
                    {
                        object val = key.GetValue("");
                        if (val != null) return val.ToString();
                    }
                }
                using (RegistryKey key = Registry.LocalMachine.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\App Paths\" + appName))
                {
                    if (key != null)
                    {
                        object val = key.GetValue("");
                        if (val != null) return val.ToString();
                    }
                }
            }
            catch {}
            return null;
        }

        static string GenerateSecureToken(int byteLength)
        {
            byte[] bytes = new byte[byteLength];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider())
            {
                rng.GetBytes(bytes);
            }
            StringBuilder sb = new StringBuilder(byteLength * 2);
            for (int i = 0; i < bytes.Length; i++) sb.Append(bytes[i].ToString("x2"));
            return sb.ToString();
        }

        static int WaitForBoundPort(Process proc, int timeoutMs)
        {
            int boundPort = 0;
            ManualResetEventSlim readyEvent = new ManualResetEventSlim(false);
            Regex readyRegex = new Regex(@"QUING_READY\s+port=(\d+)");

            Thread readerThread = new Thread(() =>
            {
                try
                {
                    string line;
                    while ((line = proc.StandardOutput.ReadLine()) != null)
                    {
                        Match m = readyRegex.Match(line);
                        if (m.Success)
                        {
                            int parsed;
                            if (int.TryParse(m.Groups[1].Value, out parsed) && parsed >= 1 && parsed <= 65535)
                            {
                                boundPort = parsed;
                                readyEvent.Set();
                                break;
                            }
                        }
                    }
                }
                catch {}
            });
            readerThread.IsBackground = true;
            readerThread.Start();

            if (!readyEvent.Wait(timeoutMs) || boundPort <= 0)
            {
                throw new TimeoutException("Companion server did not report a valid bound port within timeout.");
            }
            return boundPort;
        }

        static bool VerifyServerProof(string statusUrl, string apiToken, string expectedVersion)
        {
            try
            {
                string nonce = GenerateSecureToken(16);
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(statusUrl + "?nonce=" + nonce);
                request.Timeout = 800;
                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                using (StreamReader reader = new StreamReader(response.GetResponseStream()))
                {
                    if (response.StatusCode != HttpStatusCode.OK) return false;
                    string body = reader.ReadToEnd();
                    if (!body.Contains("\"appVersion\":\"" + expectedVersion + "\"")) return false;

                    string expectedProof;
                    using (HMACSHA256 hmac = new HMACSHA256(Encoding.UTF8.GetBytes(apiToken)))
                    {
                        byte[] sig = hmac.ComputeHash(Encoding.UTF8.GetBytes(nonce));
                        StringBuilder sb = new StringBuilder(sig.Length * 2);
                        for (int i = 0; i < sig.Length; i++) sb.Append(sig[i].ToString("x2"));
                        expectedProof = sb.ToString();
                    }
                    return body.Contains("\"proof\":\"" + expectedProof + "\"");
                }
            }
            catch
            {
                return false;
            }
        }
    }
}
