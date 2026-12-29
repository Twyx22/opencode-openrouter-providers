[CmdletBinding()]
param(
  [string]$PluginDir = (Join-Path $HOME ".config\opencode\plugins\openrouter-providers"),
  [string]$BinDir = (Join-Path $HOME ".bun\bin"),
  [switch]$NoBin
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot

if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
  throw "bun is required to install this plugin: https://bun.sh"
}
$bun = (Get-Command bun).Source

New-Item -ItemType Directory -Force -Path $PluginDir | Out-Null
$files = @("index.ts", "auto.ts", "core.ts", "cli.ts", "savings.ts", "package.json", "bun.lock", "README.md", "LICENSE")
foreach ($file in $files) {
  Copy-Item (Join-Path $repo $file) (Join-Path $PluginDir $file) -Force
}

Push-Location $PluginDir
try {
  & $bun install --production
} finally {
  Pop-Location
}

if (-not $NoBin) {
  New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
  $cmdPath = Join-Path $BinDir "openrouter-provider.cmd"
  $cliPath = Join-Path $PluginDir "cli.ts"
  $content = @"
@echo off
setlocal
for /f "tokens=2 delims=:" %%A in ('chcp') do set "OLDCP=%%A"
chcp 65001 >nul
"$bun" "$cliPath" %*
set "RC=%ERRORLEVEL%"
if defined OLDCP chcp%OLDCP% >nul
exit /b %RC%
"@
  Set-Content -Path $cmdPath -Value $content -Encoding ASCII
  Write-Host "CLI wrapper installed: $cmdPath"
}

Write-Host "Plugin installed in: $PluginDir"
Write-Host "OpenCode reloads local plugins automatically."
Write-Host "Check status with: openrouter-provider --status"
