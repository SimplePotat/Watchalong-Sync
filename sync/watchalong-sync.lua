-- Watchalong Sync helper script for MPV
-- Place in:
--   Windows:     %APPDATA%\mpv\scripts\watchalong-sync.lua
--   Flatpak MPV: ~/.var/app/io.mpv.Mpv/config/mpv/scripts/watchalong-sync.lua
--   Native MPV:  ~/.config/mpv/scripts/watchalong-sync.lua
--
-- Features:
--   1. Automatically enables MPV's JSON IPC endpoint if `input-ipc-server` is
--      not already configured in mpv.conf:
--        - Linux/macOS: /tmp/watchalong-sync-<uid>/mpv.sock (0700 user dir)
--        - Windows:     \\.\pipe\watchalong-mpv-<username>
--   2. Alt+p (`watchalong_sync/play-and-sync`):
--      Immediately starts playing MPV AND adds MPV into the synced play/pause
--      group with Twitch/YouTube VOD and Discord Chat Replay.
--   3. Alt+s (`watchalong_sync/toggle-sync`):
--      Detaches or re-attaches MPV from synced play/pause without changing
--      MPV's current pause state.
--
-- To remap keys in mpv's input.conf (mpv maps hyphens in script names to underscores):
--   Ctrl+SPACE script-binding watchalong_sync/play-and-sync
--   Alt+s      script-binding watchalong_sync/toggle-sync

local join_play_seq = 0
local toggle_seq = 0
local expected_ipc_path = ""
local overridden_ipc_path = ""

local function is_windows()
    return package.config:sub(1, 1) == "\\"
end

local function sanitize_token(val)
    if not val then return "" end
    local cleaned = tostring(val):gsub("[^a-zA-Z0-9_.-]", "")
    return cleaned:sub(1, 32)
end

local function resolve_socket_path()
    local env_sock = os.getenv("WATCHALONG_MPV_SOCKET")
    if env_sock and env_sock ~= "" then
        return env_sock, nil
    end
    if is_windows() then
        local user = sanitize_token(os.getenv("USERNAME"))
        if user ~= "" then
            return "\\\\.\\pipe\\watchalong-mpv-" .. user, nil
        end
        return "\\\\.\\pipe\\watchalong-mpv", nil
    end

    local uid = "0"
    local res = mp.command_native({
        name = "subprocess",
        args = { "id", "-u" },
        capture_stdout = true,
        playback_only = false,
    })
    if res and res.status == 0 and res.stdout then
        local parsed = res.stdout:gsub("%s+", "")
        if parsed ~= "" then
            uid = parsed
        end
    end

    local dir = "/tmp/watchalong-sync-" .. uid
    return dir .. "/mpv.sock", dir
end

local function ensure_ipc_socket()
    local sock_path, dir_path = resolve_socket_path()
    expected_ipc_path = sock_path

    local current = mp.get_property("input-ipc-server", "")
    if current ~= nil and current ~= "" then
        if current ~= sock_path then
            overridden_ipc_path = current
        end
        mp.msg.info("Watchalong Sync: using existing input-ipc-server=" .. current)
        return
    end

    if dir_path then
        mp.command_native({
            name = "subprocess",
            args = { "mkdir", "-m", "700", "-p", dir_path },
            playback_only = false,
        })
    end

    local ok, err = mp.set_property("input-ipc-server", sock_path)
    if ok then
        mp.msg.info("Watchalong Sync: enabled input-ipc-server=" .. sock_path)
    else
        mp.msg.warn("Watchalong Sync: failed to set input-ipc-server=" .. sock_path .. " (" .. tostring(err) .. ")")
    end
end

local function offline_hint(prefix)
    if overridden_ipc_path ~= "" then
        return prefix .. " (sync hub offline; mpv.conf IPC: " .. overridden_ipc_path .. ")"
    end
    return prefix .. " (sync hub offline)"
end

-- Start playing immediately and enroll MPV into synced play/pause
local function play_and_join_sync()
    if mp.get_property_bool("idle-active", false) then
        mp.osd_message("Watchalong: Load a video first", 1.6)
        return
    end

    join_play_seq = join_play_seq + 1
    mp.set_property_native("user-data/watchalong-join-play-seq", join_play_seq)
    mp.set_property_bool("pause", false)

    if mp.get_property_bool("user-data/watchalong-hub-connected", false) then
        mp.osd_message("Watchalong: Playing & Added to Sync", 1.6)
    else
        mp.osd_message(offline_hint("Watchalong: Playing"), 2.2)
    end
end

-- Toggle MPV enrollment in synced play/pause without changing playback state
local function toggle_mpv_sync()
    toggle_seq = toggle_seq + 1
    mp.set_property_native("user-data/watchalong-toggle-seq", toggle_seq)

    if not mp.get_property_bool("user-data/watchalong-hub-connected", false) then
        mp.osd_message(offline_hint("Watchalong"), 2.2)
    else
        mp.osd_message("Watchalong: Toggled MPV Sync", 1.2)
    end
end

-- Initialize user-data BEFORE opening the IPC socket to avoid connect races
mp.set_property_native("user-data/watchalong-hub-connected", false)
mp.set_property_native("user-data/watchalong-enrolled", false)
mp.set_property_native("user-data/watchalong-join-play-seq", 0)
mp.set_property_native("user-data/watchalong-toggle-seq", 0)
ensure_ipc_socket()
mp.add_key_binding("Alt+p", "play-and-sync", play_and_join_sync)
mp.add_key_binding("Alt+s", "toggle-sync", toggle_mpv_sync)
