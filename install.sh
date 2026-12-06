#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LUA_SRC="$REPO_DIR/sync/watchalong-sync.lua"
HUB_SRC="$REPO_DIR/sync/watchalong_sync.py"
BIN_DIR="${HOME}/.local/bin"
BIN_DEST="${BIN_DIR}/watchalong-sync"

UNINSTALL=0
CUSTOM_MPV_DIR=""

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
        --mpv-dir)
            if [[ $# -lt 2 ]]; then
                echo "Error: --mpv-dir requires a path" >&2
                exit 1
            fi
            CUSTOM_MPV_DIR="$2"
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

detect_mpv_script_dirs() {
    local -a dirs=()
    local xdg_cfg="${XDG_CONFIG_HOME:-$HOME/.config}"
    local native_dir="${xdg_cfg}/mpv/scripts"
    local flatpak_base="${HOME}/.var/app/io.mpv.Mpv"
    local flatpak_dir="${flatpak_base}/config/mpv/scripts"
    local snap_base="${HOME}/snap/mpv/current/.config/mpv"
    local snap_dir="${snap_base}/scripts"

    if [[ -n "$CUSTOM_MPV_DIR" ]]; then
        dirs+=("$CUSTOM_MPV_DIR")
        printf '%s\n' "${dirs[@]}"
        return
    fi

    # Flatpak MPV
    if [[ -d "$flatpak_base" ]] || (command -v flatpak >/dev/null 2>&1 && flatpak info io.mpv.Mpv >/dev/null 2>&1); then
        dirs+=("$flatpak_dir")
    fi

    # Native Linux / macOS MPV
    if [[ -d "${xdg_cfg}/mpv" ]] || command -v mpv >/dev/null 2>&1; then
        dirs+=("$native_dir")
    fi

    # Snap MPV
    if [[ -d "$snap_base" ]]; then
        dirs+=("$snap_dir")
    fi

    # Default fallback if MPV hasn't been launched or installed yet
    if [[ ${#dirs[@]} -eq 0 ]]; then
        dirs+=("$native_dir")
    fi

    printf '%s\n' "${dirs[@]}"
}

if [[ "$UNINSTALL" -eq 1 ]]; then
    removed=0
    while IFS= read -r dir; do
        target="${dir}/watchalong-sync.lua"
        if [[ -f "$target" ]]; then
            rm -f "$target"
            echo "Removed: $target"
            removed=1
        fi
    done < <(detect_mpv_script_dirs)

    if [[ -f "$BIN_DEST" ]]; then
        rm -f "$BIN_DEST"
        echo "Removed: $BIN_DEST"
        removed=1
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

installed_dirs=()
while IFS= read -r dir; do
    mkdir -p "$dir"
    cp "$LUA_SRC" "${dir}/watchalong-sync.lua"
    echo "Installed MPV script -> ${dir}/watchalong-sync.lua"
    installed_dirs+=("$dir")
done < <(detect_mpv_script_dirs)

mkdir -p "$BIN_DIR"
cp "$HUB_SRC" "$BIN_DEST"
chmod +x "$BIN_DEST"
echo "Installed sync command -> ${BIN_DEST}"

echo
if ! command -v python3 >/dev/null 2>&1; then
    echo "Warning: python3 was not found in PATH. Install Python 3 before running the sync script."
fi

echo "Next steps:"
echo "  1. Install these two browser scripts in Tampermonkey or Violentmonkey:"
echo "       - ${REPO_DIR}/src/script.js"
echo "       - ${REPO_DIR}/sync/watchalong-vod-sync.user.js"
if [[ ":${PATH}:" == *":${BIN_DIR}:"* ]]; then
    echo "  2. Start the sync bridge before watching:"
    echo "       watchalong-sync"
else
    echo "  2. Start the sync bridge before watching:"
    echo "       python3 \"${HUB_SRC}\""
    echo "     (or add ~/.local/bin to your PATH to run: watchalong-sync)"
fi
echo "  3. Restart MPV if it is already open so it loads watchalong-sync.lua."
