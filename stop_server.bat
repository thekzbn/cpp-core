@echo off
title Stop C++ Core Companion Server
echo Stopping companion server on port 8000...
powershell -NoProfile -Command "$tokenFile = Join-Path $env:LOCALAPPDATA 'Quing\C++ Core\runtime-8000.json'; if (Test-Path -LiteralPath $tokenFile) { try { $meta = Get-Content -LiteralPath $tokenFile -Raw | ConvertFrom-Json; Invoke-RestMethod -Uri 'http://localhost:8000/api/shutdown' -Method Post -Headers @{ 'X-Quing-Token' = $meta.token } -TimeoutSec 2 | Out-Null; Write-Host '[SUCCESS] Companion server stopped cleanly.' } catch { Write-Host '[INFO] Server was not running or rejected shutdown.' } } else { Write-Host '[INFO] No active runtime token found for port 8000.' }"
pause
