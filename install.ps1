param(
    [string]$MpvScriptsDir = "",
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$RepoDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$LuaSrc = Join-Path $RepoDir "sync\watchalong-sync.lua"
$HubSrc = Join-Path $RepoDir "sync\watchalong_sync.py"

if ([string]::IsNullOrWhiteSpace($env:APPDATA) -or [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    Write-Error "APPDATA or LOCALAPPDATA environment variable is missing."
    exit 1
}

# Handle stray trailing quote if caller passed a trailing backslash inside quotes via install.bat
if (-not [string]::IsNullOrWhiteSpace($MpvScriptsDir)) {
    $MpvScriptsDir = $MpvScriptsDir.Trim().TrimEnd('"')
}

$InstallDir = Join-Path $env:LOCALAPPDATA "WatchalongSync"
$HubDest = Join-Path $InstallDir "watchalong_sync.py"
$LauncherDest = Join-Path $InstallDir "Watchalong-Sync.bat"
$ManifestFile = Join-Path $InstallDir "installed-paths.txt"

$ProgramsDir = [Environment]::GetFolderPath('Programs')
if ([string]::IsNullOrWhiteSpace($ProgramsDir)) {
    $ProgramsDir = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
}
$ShortcutPath = Join-Path $ProgramsDir "Watchalong Sync.lnk"

function Get-MpvScriptDirs {
    if (-not [string]::IsNullOrWhiteSpace($MpvScriptsDir)) {
        return @($MpvScriptsDir)
    }

    $dirs = New-Object System.Collections.Generic.List[string]
    function Add-Dir([string]$path) {
        if ([string]::IsNullOrWhiteSpace($path)) { return }
        foreach ($d in $dirs) {
            if ($d.Equals($path, [System.StringComparison]::OrdinalIgnoreCase)) { return }
        }
        $dirs.Add($path)
    }

    # 1. Explicit MPV_HOME
    if (-not [string]::IsNullOrWhiteSpace($env:MPV_HOME)) {
        Add-Dir (Join-Path $env:MPV_HOME "scripts")
    }

    # 2. Portable MPV alongside mpv.exe in PATH
    $mpvCmd = Get-Command mpv -ErrorAction SilentlyContinue
    if ($mpvCmd -and $mpvCmd.Source) {
        $mpvExeDir = Split-Path -Parent $mpvCmd.Source
        $portableCfg = Join-Path $mpvExeDir "portable_config"
        if (Test-Path -LiteralPath $portableCfg) {
            Add-Dir (Join-Path $portableCfg "scripts")
        }
    }

    # 3. Scoop MPV (user and global)
    foreach ($scoopRoot in @((Join-Path $env:USERPROFILE "scoop"), "C:\ProgramData\scoop")) {
        $scoopMpv = Join-Path $scoopRoot "apps\mpv\current"
        if (Test-Path -LiteralPath $scoopMpv) {
            $scoopPortable = Join-Path $scoopMpv "portable_config"
            if (Test-Path -LiteralPath $scoopPortable) {
                Add-Dir (Join-Path $scoopPortable "scripts")
            }
        }
    }

    # 4. mpv.net
    $mpvNetDir = Join-Path $env:APPDATA "mpv.net"
    if (Test-Path -LiteralPath $mpvNetDir) {
        Add-Dir (Join-Path $mpvNetDir "scripts")
    }

    # 5. Standard %APPDATA%\mpv\scripts (always include if %APPDATA%\mpv exists or nothing else found)
    $stdMpvDir = Join-Path $env:APPDATA "mpv"
    if ((Test-Path -LiteralPath $stdMpvDir) -or ($dirs.Count -eq 0)) {
        Add-Dir (Join-Path $stdMpvDir "scripts")
    }

    return $dirs.ToArray()
}

function Test-Python39 {
    $candidates = @(
        @("py", @("-3", "-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)")),
        @("python", @("-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)")),
        @("python3", @("-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)"))
    )
    foreach ($entry in $candidates) {
        $exe = $entry[0]
        $args = $entry[1]
        if (Get-Command $exe -ErrorAction SilentlyContinue) {
            try {
                & $exe @args *> $null
                if ($LASTEXITCODE -eq 0) {
                    return $true
                }
            } catch {
                # Ignore stub/launch errors and try next candidate
            }
        }
    }
    return $false
}

if ($Uninstall) {
    $removed = $false
    $luaTargets = New-Object System.Collections.Generic.List[string]
    foreach ($dir in (Get-MpvScriptDirs)) {
        $luaTargets.Add((Join-Path $dir "watchalong-sync.lua"))
    }
    if (Test-Path -LiteralPath $ManifestFile) {
        foreach ($line in (Get-Content -LiteralPath $ManifestFile -ErrorAction SilentlyContinue)) {
            if (-not [string]::IsNullOrWhiteSpace($line)) {
                $luaTargets.Add($line.Trim())
            }
        }
    }

    $seen = @{}
    foreach ($path in $luaTargets) {
        $key = $path.ToLowerInvariant()
        if ($seen.ContainsKey($key)) { continue }
        $seen[$key] = $true
        if (Test-Path -LiteralPath $path) {
            Remove-Item -LiteralPath $path -Force
            Write-Host "Removed: $path"
            $removed = $true
        }
    }

    if (Test-Path -LiteralPath $ShortcutPath) {
        Remove-Item -LiteralPath $ShortcutPath -Force
        Write-Host "Removed: $ShortcutPath"
        $removed = $true
    }

    if (Test-Path -LiteralPath $InstallDir) {
        try {
            Remove-Item -LiteralPath $InstallDir -Recurse -Force
            Write-Host "Removed: $InstallDir"
            $removed = $true
        } catch {
            Write-Warning "Could not remove $InstallDir (Watchalong Sync may still be running). Close it and re-run uninstall."
            exit 1
        }
    }

    if (-not $removed) {
        Write-Host "Nothing to remove."
    } else {
        Write-Host "Uninstall complete."
    }
    exit 0
}

if (-not (Test-Path -LiteralPath $LuaSrc) -or -not (Test-Path -LiteralPath $HubSrc)) {
    Write-Error "Run install.bat / install.ps1 from inside the extracted Watchalong-Sync repository folder."
    exit 1
}

Write-Host "Installing Watchalong Sync for Windows..."
Write-Host ""

# 1. Install MPV Lua script into detected (or custom) MPV scripts folder(s)
$targetDirs = Get-MpvScriptDirs
$installedLuaPaths = New-Object System.Collections.Generic.List[string]
foreach ($dir in $targetDirs) {
    [System.IO.Directory]::CreateDirectory($dir) | Out-Null
    $luaDest = Join-Path $dir "watchalong-sync.lua"
    Copy-Item -LiteralPath $LuaSrc -Destination $luaDest -Force
    $installedLuaPaths.Add($luaDest)
    Write-Host "Installed MPV script -> $luaDest"
}

# 2. Install sync hub, manifest, and CRLF launcher into %LOCALAPPDATA%\WatchalongSync\
[System.IO.Directory]::CreateDirectory($InstallDir) | Out-Null
Copy-Item -LiteralPath $HubSrc -Destination $HubDest -Force
[System.IO.File]::WriteAllLines($ManifestFile, $installedLuaPaths.ToArray(), (New-Object System.Text.UTF8Encoding($false)))

$launcherContent = @'
@echo off
setlocal
title Watchalong Sync
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"

set "PY_CMD="
py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)" >nul 2>nul
if "%errorlevel%"=="0" (
    set "PY_CMD=py -3"
    goto :run_hub
)

python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)" >nul 2>nul
if "%errorlevel%"=="0" (
    set "PY_CMD=python"
    goto :run_hub
)

python3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)" >nul 2>nul
if "%errorlevel%"=="0" (
    set "PY_CMD=python3"
    goto :run_hub
)

echo Python 3.9 or newer was not found.
echo Download Python from https://www.python.org/downloads/ and check "Add python.exe to PATH".
echo.
pause
exit /b 1

:run_hub
%PY_CMD% "%~dp0watchalong_sync.py" %*
set "EXIT_CODE=%errorlevel%"
if not "%EXIT_CODE%"=="0" if not "%EXIT_CODE%"=="-1073741510" (
    echo.
    echo Watchalong Sync exited with code %EXIT_CODE%.
    pause
)
exit /b %EXIT_CODE%
'@
$launcherCrlf = ($launcherContent -replace "\r?\n", "`r`n") + "`r`n"
[System.IO.File]::WriteAllText($LauncherDest, $launcherCrlf, [System.Text.Encoding]::ASCII)
Write-Host "Installed sync launcher -> $LauncherDest"

# 3. Create Start Menu shortcut (best-effort; use USERPROFILE as WorkingDirectory so uninstall never locks InstallDir)
$shortcutCreated = $false
try {
    $wsh = New-Object -ComObject WScript.Shell
    $shortcut = $wsh.CreateShortcut($ShortcutPath)
    $shortcut.TargetPath = $LauncherDest
    $shortcut.WorkingDirectory = $env:USERPROFILE
    $shortcut.Description = "Unified script for youtube/twitch vods, MPV videos and discord replays"
    $shortcut.Save()
    $shortcutCreated = $true
    Write-Host "Created Start Menu shortcut -> $ShortcutPath"
} catch {
    Write-Warning "Could not create Start Menu shortcut ($($_.Exception.Message)). You can still run $LauncherDest directly."
}

# 4. Check for a real Python 3.9+ interpreter (avoids Microsoft Store stub false positives)
Write-Host ""
if (-not (Test-Python39)) {
    Write-Warning "Python 3.9+ was not found. Install Python from https://www.python.org/downloads/ (check 'Add python.exe to PATH')."
    Write-Host ""
}

Write-Host "Next steps:"
Write-Host "  1. Install these two browser scripts in Tampermonkey or Violentmonkey:"
Write-Host "       - $(Join-Path $RepoDir 'src\script.js')"
Write-Host "       - $(Join-Path $RepoDir 'sync\watchalong-vod-sync.user.js')"
if ($shortcutCreated) {
    Write-Host "  2. Start 'Watchalong Sync' from your Start Menu, or run:"
    Write-Host "       $LauncherDest"
} else {
    Write-Host "  2. Start Watchalong Sync by running:"
    Write-Host "       $LauncherDest"
}
Write-Host "  3. Restart MPV if it is already open so it loads watchalong-sync.lua."
Write-Host '     (Using a custom MPV folder? Re-run with: .\install.bat -MpvScriptsDir "C:\path\to\mpv\portable_config\scripts")'
