#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
LUA_SRC="${REPO_DIR}/sync/watchalong-sync.lua"
HUB_SRC="${REPO_DIR}/sync/watchalong_sync.py"
BIN_DIR="${HOME}/.local/bin"
BIN_DEST="${BIN_DIR}/watchalong-sync"

XDG_STATE_DIR="${HOME}/.local/state"
if [[ -n "${XDG_STATE_HOME:-}" && "${XDG_STATE_HOME}" == /* ]]; then
    XDG_STATE_DIR="${XDG_STATE_HOME}"
fi
STATE_DIR="${XDG_STATE_DIR}/watchalong-sync"
MANIFEST_FILE="${STATE_DIR}/installed-paths"

UNINSTALL=0
CUSTOM_MPV_DIR=""
HAS_CUSTOM_MPV_DIR=0

usage() {
    cat <<EOF
Usage: ./install.sh [options]

Options:
  --mpv-dir <path>   Install watchalong-sync.lua into a specific MPV scripts folder
  --uninstall        Remove installed MPV script(s) and ~/.local/bin/watchalong-sync
  -h, --help         Show this help
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --uninstall)
            UNINSTALL=1
            shift
            ;;
        --mpv-dir=*)
            CUSTOM_MPV_DIR="${1#--mpv-dir=}"
            HAS_CUSTOM_MPV_DIR=1
            shift
            ;;
        --mpv-dir)
            if [[ $# -lt 2 ]]; then
                echo "Error: --mpv-dir requires a path" >&2
                exit 1
            fi
            CUSTOM_MPV_DIR="$2"
            HAS_CUSTOM_MPV_DIR=1
            shift 2
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "Unknown option: $1" >&2
            usage >&2
            exit 1
            ;;
    esac
done

if [[ "$HAS_CUSTOM_MPV_DIR" -eq 1 && -z "$CUSTOM_MPV_DIR" ]]; then
    echo "Error: --mpv-dir cannot be empty" >&2
    exit 1
fi

if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
    echo "Warning: Running as root will install into ${HOME}. Run without sudo for your normal user account." >&2
fi

MPV_DIRS=()
SNAP_MPV_DETECTED=0

add_unique_dir() {
    local candidate="$1"
    local existing
    for existing in "${MPV_DIRS[@]+"${MPV_DIRS[@]}"}"; do
        if [[ "$existing" == "$candidate" ]]; then
            return
        fi
    done
    MPV_DIRS+=("$candidate")
}

detect_mpv_script_dirs() {
    MPV_DIRS=()
    SNAP_MPV_DETECTED=0

    if [[ "$HAS_CUSTOM_MPV_DIR" -eq 1 ]]; then
        add_unique_dir "$CUSTOM_MPV_DIR"
        return
    fi

    local xdg_cfg="${HOME}/.config"
    if [[ -n "${XDG_CONFIG_HOME:-}" && "${XDG_CONFIG_HOME}" == /* ]]; then
        xdg_cfg="${XDG_CONFIG_HOME}"
    fi
    local native_dir="${xdg_cfg}/mpv/scripts"
    local flatpak_base="${HOME}/.var/app/io.mpv.Mpv"
    local flatpak_dir="${flatpak_base}/config/mpv/scripts"

    # Explicit MPV_HOME override
    if [[ -n "${MPV_HOME:-}" ]]; then
        add_unique_dir "${MPV_HOME}/scripts"
    fi

    # Flatpak MPV
    if [[ -d "$flatpak_base" ]] || (command -v flatpak >/dev/null 2>&1 && flatpak info io.mpv.Mpv >/dev/null 2>&1); then
        add_unique_dir "$flatpak_dir"
    fi

    # Detect Snap MPV (do not confuse /snap/bin/mpv with native MPV)
    local mpv_bin
    mpv_bin="$(command -v mpv 2>/dev/null || true)"
    if [[ "$mpv_bin" == /snap/* ]] || [[ -d "${HOME}/snap/mpv" ]] || (command -v snap >/dev/null 2>&1 && snap list mpv >/dev/null 2>&1); then
        SNAP_MPV_DETECTED=1
    fi

    # Native Linux / macOS MPV
    if [[ -d "${xdg_cfg}/mpv" ]] || [[ -n "$mpv_bin" && "$mpv_bin" != /snap/* ]]; then
        add_unique_dir "$native_dir"
    fi

    # Default fallback if MPV hasn't been launched or installed yet
    if [[ ${#MPV_DIRS[@]} -eq 0 ]]; then
        add_unique_dir "$native_dir"
    fi
}

detect_mpv_script_dirs

if [[ "$UNINSTALL" -eq 1 ]]; then
    removed=0
    declare -a targets=()
    for dir in "${MPV_DIRS[@]}"; do
        targets+=("${dir}/watchalong-sync.lua")
    done

    if [[ -f "$MANIFEST_FILE" ]]; then
        while IFS= read -r line || [[ -n "$line" ]]; do
            [[ -n "$line" ]] && targets+=("$line")
        done < "$MANIFEST_FILE"
    fi

    for target in "${targets[@]+"${targets[@]}"}"; do
        if [[ -f "$target" || -L "$target" ]]; then
            rm -f -- "$target"
            echo "Removed: $target"
            removed=1
        fi
    done

    if [[ -f "$BIN_DEST" || -L "$BIN_DEST" ]]; then
        rm -f -- "$BIN_DEST"
        echo "Removed: $BIN_DEST"
        removed=1
    fi

    if [[ -f "$MANIFEST_FILE" || -L "$MANIFEST_FILE" ]]; then
        rm -f -- "$MANIFEST_FILE"
        rmdir -- "$STATE_DIR" 2>/dev/null || true
    fi

    if [[ "$removed" -eq 0 ]]; then
        echo "Nothing to remove."
    else
        echo "Uninstall complete."
    fi
    exit 0
fi

if [[ ! -f "$LUA_SRC" || ! -f "$HUB_SRC" ]]; then
    echo "Error: Run install.sh from inside the Watchalong-Sync repository." >&2
    exit 1
fi

echo "Installing Watchalong Sync..."
echo

mkdir -p -- "$STATE_DIR"
: > "$MANIFEST_FILE"

for dir in "${MPV_DIRS[@]}"; do
    mkdir -p -- "$dir"
    dest="${dir}/watchalong-sync.lua"
    rm -f -- "$dest"
    cp -- "$LUA_SRC" "$dest"
    chmod 0644 -- "$dest"
    printf '%s\n' "$dest" >> "$MANIFEST_FILE"
    echo "Installed MPV script -> ${dest}"
done

mkdir -p -- "$BIN_DIR"
rm -f -- "$BIN_DEST"
cp -- "$HUB_SRC" "$BIN_DEST"
chmod 0755 -- "$BIN_DEST"
echo "Installed sync command -> ${BIN_DEST}"

if [[ "$SNAP_MPV_DETECTED" -eq 1 && "$HAS_CUSTOM_MPV_DIR" -eq 0 ]]; then
    echo
    echo "Note: Snap MPV detected. Snap's sandbox isolates /tmp so MPV IPC cannot share /tmp with the host."
    echo "Use Flatpak or native MPV, or configure a shared socket inside ~/snap/mpv/current/ via --mpv-socket and mpv.conf."
fi

echo
if ! command -v python3 >/dev/null 2>&1; then
    echo "Warning: python3 was not found in PATH. Install Python 3.7+ before running the sync script."
elif ! python3 -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 7) else 1)' >/dev/null 2>&1; then
    echo "Warning: Python 3.7+ is required (found: $(python3 --version 2>&1))."
fi

echo "Next steps:"
echo "  1. Install these two browser scripts in Tampermonkey or Violentmonkey:"
echo "       - ${REPO_DIR}/src/script.js"
echo "       - ${REPO_DIR}/sync/watchalong-vod-sync.user.js"
if command -v watchalong-sync >/dev/null 2>&1; then
    echo "  2. Start the sync bridge before watching:"
    echo "       watchalong-sync"
else
    echo "  2. Start the sync bridge before watching:"
    echo "       \"${BIN_DEST}\""
    echo "     (or add ~/.local/bin to your PATH to run: watchalong-sync)"
fi
echo "  3. Restart MPV if it is already open so it loads watchalong-sync.lua."
