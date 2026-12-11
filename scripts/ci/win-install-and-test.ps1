# Windows only. Silently installs release/PaprWork-Setup-*.exe the way a user would,
# runs the agent shell checks against the installed app, then launches it and waits
# for the gateway to answer /health. Used by release.yml and windows-installer-e2e.yml.
$ErrorActionPreference = "Stop"
$exe = Get-ChildItem release/PaprWork-Setup-*.exe | Select-Object -First 1
if (-not $exe) { throw "no installer in release/" }
Write-Host "Installer: $($exe.Name) $([math]::Round($exe.Length/1MB)) MB"
$dir = "$env:RUNNER_TEMP\PaprWorkInstallTest"
Start-Process -FilePath $exe.FullName -ArgumentList "/S","/D=$dir" -Wait
# NSIS /S can hand off to a child process; wait for the install to really finish.
# 6 min: the 305 MB silent install sometimes takes >3 min on hosted runners (flaked
# on master 12-07, release/v2.7.20, v2.7.21, development 12-10).
for ($i = 0; $i -lt 180; $i++) {
  $busy = Get-Process | Where-Object { $_.Name -like "PaprWork-Setup*" -or $_.Name -like "Un_A*" }
  if (-not $busy -and (Test-Path "$dir\resources\git\usr\bin\sh.exe")) { break }
  Start-Sleep -Seconds 2
}
if (!(Test-Path "$dir\resources\git\usr\bin\sh.exe")) {
  $busy = (Get-Process | Where-Object { $_.Name -like "PaprWork-Setup*" -or $_.Name -like "Un_A*" } | ForEach-Object Name) -join ","
  throw "bundled Git Bash missing after install ($dir); installer still running: [$busy]; contents: $((Get-ChildItem $dir -ErrorAction SilentlyContinue | ForEach-Object Name) -join ',')"
}
Write-Host "Installed to $dir"

node scripts/ci/win-installed-e2e.mjs "$dir"
if ($LASTEXITCODE -ne 0) { throw "agent shell checks failed" }

$app = Get-ChildItem $dir -Filter "*.exe" | Where-Object { $_.Name -notmatch "Uninstall" } | Select-Object -First 1
Write-Host "Launching $($app.FullName)"
# Launch like a user with no Git: strip every Git dir from PATH (runners ship Git),
# so the gateway can only find git via the bundled resources\git.
$savedPath = $env:PATH
$env:PATH = ($env:PATH -split ";" | Where-Object { $_ -and $_ -notmatch "\\Git\\" -and -not (Test-Path (Join-Path $_ "git.exe")) }) -join ";"
if (Get-Command git -ErrorAction SilentlyContinue) { throw "test setup: git still on PATH" }
$p = Start-Process -FilePath $app.FullName -PassThru
$env:PATH = $savedPath
$ok = $false; $r = $null
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Seconds 3
  try { $r = Invoke-RestMethod -Uri "http://127.0.0.1:18789/health" -TimeoutSec 3; if ($r.git -ne $null) { Write-Host "gateway /health: $($r | ConvertTo-Json -Compress)"; $ok = $true; break } } catch {}
}
Get-Process | Where-Object { $_.Path -like "$dir*" } | Stop-Process -Force -ErrorAction SilentlyContinue
if (-not $ok) { throw "installed app never answered /health" }
if ($r.git -ne $true) { throw "gateway cannot spawn git without a system Git (cloud install would fail: spawn git ENOENT)" }
Write-Host "gateway finds bundled git with no system Git: OK"
Start-Process -FilePath "$dir\Uninstall Papr Work.exe" -ArgumentList "/S" -Wait -ErrorAction SilentlyContinue
Write-Host "Windows installer E2E: OK"
