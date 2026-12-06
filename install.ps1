param(
    [string]$MpvScriptsDir = "",
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$RepoDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$LuaSrc = Join-Path $RepoDir "sync\watchalong-sync.lua"
$HubSrc = Join-Path $RepoDir "sync\watchalong_sync.py"

if ([string]::IsNullOrWhiteSpace($MpvScriptsDir)) {
    $MpvScriptsDir = Join-Path $env:APPDATA "mpv\scripts"
}

$LuaDest = Join-Path $MpvScriptsDir "watchalong-sync.lua"
$InstallDir = Join-Path $env:LOCALAPPDATA "WatchalongSync"
$HubDest = Join-Path $InstallDir "watchalong_sync.py"
$LauncherDest = Join-Path $InstallDir "Watchalong-Sync.bat"
$ShortcutPath = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Watchalong Sync.lnk"

if ($Uninstall) {
    $removed = $false
    foreach ($path in @($LuaDest, $ShortcutPath)) {
        if (Test-Path -LiteralPath $path) {
            Remove-Item -LiteralPath $path -Force
            Write-Host "Removed: $path"
            $removed = $true
        }
    }
    if (Test-Path -LiteralPath $InstallDir) {
        Remove-Item -LiteralPath $InstallDir -Recurse -Force
        Write-Host "Removed: $InstallDir"
        $removed = $true
    }
    if (-not $removed) {
        Write-Host "Nothing to remove."
    } else {
        Write-Host "Uninstall complete."
    }
    exit 0
}

if (-not (Test-Path -LiteralPath $LuaSrc) -or -not (Test-Path -LiteralPath $HubSrc)) {
    Write-Error "Run install.ps1 from inside the Watchalong-Sync repository folder."
    exit 1
}

Write-Host "Installing Watchalong Sync for Windows..."
Write-Host ""

# 1. Install MPV Lua script into %APPDATA%\mpv\scripts\ (or custom -MpvScriptsDir)
New-Item -ItemType Directory -Path $MpvScriptsDir -Force | Out-Null
Copy-Item -LiteralPath $LuaSrc -Destination $LuaDest -Force
Write-Host "Installed MPV script -> $LuaDest"

# 2. Install sync hub + launcher into %LOCALAPPDATA%\WatchalongSync\
New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
Copy-Item -LiteralPath $HubSrc -Destination $HubDest -Force

$launcherContent = @"
@echo off
title Watchalong Sync
where py >nul 2>nul
if %errorlevel%==0 (
    py -3 "%~dp0watchalong_sync.py" %*
) else (
    python "%~dp0watchalong_sync.py" %*
)
if errorlevel 1 (
    echo.
    echo Watchalong Sync exited with an error. Make sure Python 3 is installed.
    pause
)
"@
Set-Content -LiteralPath $LauncherDest -Value $launcherContent -Encoding ASCII
Write-Host "Installed sync launcher -> $LauncherDest"

# 3. Create Start Menu shortcut (best-effort)
try {
    $wsh = New-Object -ComObject WScript.Shell
    $shortcut = $wsh.CreateShortcut($ShortcutPath)
    $shortcut.TargetPath = $LauncherDest
    $shortcut.WorkingDirectory = $InstallDir
    $shortcut.Description = "Unified script for youtube/twitch vods, MPV videos and discord replays"
    $shortcut.Save()
    Write-Host "Created Start Menu shortcut -> $ShortcutPath"
} catch {
    # Non-fatal if Start Menu shortcut creation is blocked
}

# 4. Check for Python 3
$hasPy = (Get-Command py -ErrorAction SilentlyContinue) -or (Get-Command python -ErrorAction SilentlyContinue)
Write-Host ""
if (-not $hasPy) {
    Write-Warning "Python 3 was not found in PATH. Install Python 3 from https://www.python.org/downloads/ (check 'Add python.exe to PATH')."
    Write-Host ""
}

Write-Host "Next steps:"
Write-Host "  1. Install these two browser scripts in Tampermonkey or Violentmonkey:"
Write-Host "       - $(Join-Path $RepoDir 'src\script.js')"
Write-Host "       - $(Join-Path $RepoDir 'sync\watchalong-vod-sync.user.js')"
Write-Host "  2. Start 'Watchalong Sync' from your Start Menu, or run:"
Write-Host "       $LauncherDest"
Write-Host "  3. Restart MPV if it is already open so it loads watchalong-sync.lua."
Write-Host "     (Using portable MPV? Re-run with: .\install.ps1 -MpvScriptsDir 'C:\path\to\mpv\portable_config\scripts')"
