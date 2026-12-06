# Watchalong Sync

Unified script for youtube/twitch vods, MPV videos and discord replays.

Forked from [Cerlancism/discord-chat-replay](https://github.com/Cerlancism/discord-chat-replay). Lets you rewatch a movie watchalong stream with the YouTube or Twitch VOD, your movie file in MPV, and the live Discord chat all pausing and playing together. Works on Linux and Windows.

## What you need

- Python 3.9+
- Tampermonkey or Violentmonkey in your browser
- MPV

## Install

Download and extract the ZIP (or clone this repo), then:

### 1. Run the installer

- **Windows**: Double-click `install.bat`.
  - Installs the MPV script (auto-detecting normal MPV, Scoop, portable MPV in PATH, and mpv.net), puts the launcher in `%LOCALAPPDATA%\WatchalongSync\`, and adds **Watchalong Sync** to your Start Menu.
  - Using a custom portable MPV folder? Run: `.\install.bat -MpvScriptsDir "C:\path\to\mpv\portable_config\scripts"`
- **Linux**: Run:
  ```bash
  ./install.sh
  ```
  - Auto-detects Flatpak and native MPV, installs the MPV script, and puts the `watchalong-sync` command in `~/.local/bin/`.
  - Using a custom MPV folder? Run: `./install.sh --mpv-dir "/path/to/mpv/scripts"`

### 2. Install the browser scripts

Add both scripts to Tampermonkey or Violentmonkey:
- `src/script.js` (Discord chat replay)
- `sync/watchalong-vod-sync.user.js` (YouTube and Twitch sync)

*(If you update the repo later with `git pull`, re-run the installer to copy the updated scripts. To uninstall, run `./install.sh --uninstall` on Linux or `.\install.bat -Uninstall` on Windows.)*

## How to use

1. Start Watchalong Sync:
   - **Windows**: Open **Watchalong Sync** from the Start Menu (or run `py -3 sync\watchalong_sync.py`).
   - **Linux**: Run `watchalong-sync` (or `python3 sync/watchalong_sync.py`).
2. Open your movie in MPV, go to the start, and leave it paused. MPV stays out of sync at first so you can watch the streamer's intro without starting the movie early.
3. Open the YouTube video or Twitch VOD in your browser, go to where you want to start, and pause it.
4. Open Discord in your browser, scroll to the matching message, right-click it, and click **Queue Start**.
5. Press **Play** on YouTube or Twitch. Discord chat replay will start rolling from your queued message in sync with the VOD.
6. When the streamer counts down to start the movie, press **Alt+p** in MPV. MPV will start playing and join the synced play/pause group.

After that, pausing or unpausing in MPV, YouTube/Twitch, or Discord will pause and unpause everything together.

## Controls

- **Discord message right-click -> Queue Start**: Pick where chat replay starts (hold Shift while clicking to start right away without waiting for YouTube/Twitch).
- **Discord button next to `+`**: Click to pause/resume, Shift+click to stop, right-click for speed and sync options.
- **YouTube / Twitch sync button** (in the player bar): Click to turn sync on/off, Shift+click or right-click to detach just that tab.
- **MPV `Alt+p`**: Start playing MPV and add it to play/pause sync.
- **MPV `Alt+s`**: Remove or re-add MPV from sync without pausing it (useful for intermissions or after the movie ends).
- **Status page**: Open `http://127.0.0.1:47821` in your browser if you want a simple control panel for everything.

To change the MPV hotkeys, add these lines to your MPV `input.conf` with whatever keys you want:
```conf
Alt+p script-binding watchalong_sync/play-and-sync
Alt+s script-binding watchalong_sync/toggle-sync
```
