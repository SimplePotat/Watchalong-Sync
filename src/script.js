// ==UserScript==
// @name         Discord Chat Replay
// @namespace    http://tampermonkey.net/
// @version      0.3.2
// @description  Rewind past Discord Chat activity in realtime with Queue Start in message context menu, Pause/Resume next to '+', and Watchalong Sync (YouTube, Twitch VOD, MPV).
// @author       Cerlancism (adapted)
// @match        https://discord.com/*
// @match        https://ptb.discord.com/*
// @match        https://canary.discord.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=discord.com
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      127.0.0.1
// @noframes
// ==/UserScript==

(function ()
{
    'use strict';

    const pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

    const DISCORD_EPOCH = 1420070400000n;
    const SYNC_HOST = '127.0.0.1';
    const SYNC_PORT = 47821;
    const SYNC_WS_URL = `ws://${SYNC_HOST}:${SYNC_PORT}/ws?client=discord`;
    const SYNC_HTTP_BASE = `http://${SYNC_HOST}:${SYNC_PORT}`;
    const HARD_JUMP_STORAGE_KEY = 'dcr_pending_hard_jump_v1';
    const HARD_JUMP_GUARD_KEY = 'dcr_last_hard_jump_v1';
    const HARD_JUMP_TTL_MS = 45000;
    const HARD_JUMP_COOLDOWN_MS = 30000;

    // Legacy fallback XPaths kept only if semantic DOM queries ever fail
    const MainChatXpath = `//*[@id="app-mount"]/div[2]/div[1]/div[1]/div/div[2]/div/div/div/div/div[3]/div[3]/main/div[1]/div[1]`;
    const SplitChatXpath = `//*[@id="app-mount"]/div[2]/div[1]/div[1]/div/div[2]/div/div/div/div/div[5]/div[3]/div[2]/section/div[1]/div`;

    info("Loaded Script v0.3.2");

    function isDiscordChatRoute()
    {
        return location.pathname.startsWith('/channels/') || Boolean(document.querySelector('ol[data-list-id="chat-messages"]'));
    }

    //#region Storage Helpers
    function loadSetting(key, fallback)
    {
        try
        {
            if (typeof GM_getValue === 'function')
            {
                return GM_getValue(key, fallback);
            }
            const raw = localStorage.getItem(`dcr_${key}`);
            return raw === null ? fallback : JSON.parse(raw);
        }
        catch
        {
            return fallback;
        }
    }

    function saveSetting(key, value)
    {
        try
        {
            if (typeof GM_setValue === 'function')
            {
                GM_setValue(key, value);
                return;
            }
            localStorage.setItem(`dcr_${key}`, JSON.stringify(value));
        }
        catch
        {
            // Ignore storage errors
        }
    }
    //#endregion

    //#region SVG Icons
    const ICON_PAUSE = `
        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <rect x="6" y="4" width="4.5" height="16" rx="1.5"></rect>
            <rect x="13.5" y="4" width="4.5" height="16" rx="1.5"></rect>
        </svg>`;

    const ICON_PLAY = `
        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M7.5 4.8a1.5 1.5 0 0 1 2.26-1.29l10.2 6.2a1.5 1.5 0 0 1 0 2.58l-10.2 6.2A1.5 1.5 0 0 1 7.5 17.2V4.8Z"></path>
        </svg>`;

    const ICON_QUEUE_START = `
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M4 5.5a1 1 0 0 1 1-1h1.5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-13ZM10.5 5.4a1.2 1.2 0 0 1 1.82-1.03l8.8 5.6a1.2 1.2 0 0 1 0 2.06l-8.8 5.6a1.2 1.2 0 0 1-1.82-1.03V5.4Z"></path>
        </svg>`;
    //#endregion

    //#region Styles
    function injectStyles()
    {
        if (document.getElementById('dcr-styles')) return;
        const style = document.createElement('style');
        style.id = 'dcr-styles';
        style.textContent = `
            .dcr-chatbar-controls {
                display: flex;
                align-items: center;
                flex-shrink: 0;
                height: 44px;
                margin-right: 4px;
                position: relative;
            }
            .dcr-chatbar-controls.dcr-floating-readonly {
                position: absolute;
                left: 16px;
                bottom: 16px;
                z-index: 20;
                height: 38px;
                padding: 2px;
                border-radius: 8px;
                background: var(--channeltextarea-background, #383a40);
                border: 1px solid var(--background-modifier-accent, rgba(255, 255, 255, 0.08));
                box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
            }
            .dcr-pause-btn {
                position: relative;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                width: 34px;
                height: 34px;
                padding: 0;
                margin: 0;
                border: none;
                border-radius: 6px;
                background: transparent;
                color: var(--interactive-normal, #b5bac1);
                cursor: pointer;
                transition: color 0.15s ease, background-color 0.15s ease, transform 0.08s ease;
            }
            .dcr-pause-btn:hover {
                color: var(--interactive-hover, #dbdee1);
                background: var(--background-modifier-hover, rgba(78, 80, 88, 0.3));
            }
            .dcr-pause-btn:active {
                transform: scale(0.95);
            }
            .dcr-pause-btn.dcr-state-idle {
                opacity: 0.65;
            }
            .dcr-pause-btn.dcr-state-idle:hover {
                opacity: 1;
            }
            .dcr-pause-btn.dcr-state-queued {
                color: #7984f5;
                background: rgba(88, 101, 242, 0.2);
                box-shadow: inset 0 0 0 1.5px rgba(88, 101, 242, 0.65);
            }
            .dcr-pause-btn.dcr-state-queued:hover {
                color: #ffffff;
                background: rgba(88, 101, 242, 0.36);
            }
            .dcr-pause-btn.dcr-state-playing {
                color: var(--text-positive, #23a55a);
            }
            .dcr-pause-btn.dcr-state-playing:hover {
                color: var(--text-positive, #2dc770);
                background: rgba(35, 165, 90, 0.14);
            }
            .dcr-pause-btn.dcr-state-paused {
                color: var(--status-warning, #f0b232);
                background: rgba(240, 178, 50, 0.14);
            }
            .dcr-pause-btn.dcr-state-paused:hover {
                color: #ffd166;
                background: rgba(240, 178, 50, 0.22);
            }
            .dcr-icon-slot {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                pointer-events: none;
            }
            .dcr-sync-dot {
                position: absolute;
                right: 4px;
                bottom: 4px;
                width: 7px;
                height: 7px;
                border-radius: 50%;
                border: 1.5px solid var(--channeltextarea-background, #383a40);
                display: none;
                pointer-events: none;
            }
            .dcr-sync-dot.dcr-sync-on {
                display: block;
                background: #23a55a;
            }
            .dcr-sync-dot.dcr-sync-off {
                display: block;
                background: #80848e;
            }
            .dcr-queued-message {
                box-shadow: inset 3px 0 0 #5865f2 !important;
                background-color: rgba(88, 101, 242, 0.1) !important;
            }
            .dcr-popover {
                position: fixed;
                z-index: 10000;
                min-width: 265px;
                padding: 10px 12px;
                border-radius: 8px;
                background: var(--background-floating, #111214);
                border: 1px solid var(--background-modifier-accent, rgba(255, 255, 255, 0.08));
                box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
                color: var(--text-normal, #f2f3f5);
                font-family: var(--font-primary, "gg sans", system-ui, sans-serif);
                font-size: 13px;
                line-height: 1.35;
                user-select: none;
            }
            .dcr-popover-title {
                display: flex;
                align-items: center;
                justify-content: space-between;
                font-weight: 700;
                font-size: 12px;
                letter-spacing: 0.02em;
                text-transform: uppercase;
                color: var(--header-secondary, #b5bac1);
                margin-bottom: 8px;
            }
            .dcr-popover-time {
                font-family: var(--font-code, ui-monospace, monospace);
                font-size: 12px;
                color: var(--text-muted, #949ba4);
                margin-bottom: 8px;
            }
            .dcr-popover-row {
                display: flex;
                gap: 6px;
                margin-bottom: 8px;
            }
            .dcr-popover-btn {
                flex: 1;
                border: none;
                border-radius: 5px;
                padding: 6px 8px;
                font-size: 12px;
                font-weight: 600;
                cursor: pointer;
                color: var(--text-normal, #f2f3f5);
                background: var(--background-modifier-accent, rgba(78, 80, 88, 0.48));
                transition: background-color 0.12s ease;
            }
            .dcr-popover-btn:hover:not(:disabled) {
                background: var(--brand-500, #5865f2);
                color: #fff;
            }
            .dcr-popover-btn:disabled {
                opacity: 0.45;
                cursor: not-allowed;
            }
            .dcr-popover-btn.dcr-active {
                background: var(--brand-500, #5865f2);
                color: #fff;
            }
            .dcr-popover-btn.dcr-amber {
                background: rgba(240, 178, 50, 0.22);
                color: #ffd166;
            }
            .dcr-popover-btn.dcr-amber:hover {
                background: #b58118;
                color: #fff;
            }
            .dcr-popover-btn.dcr-danger:hover {
                background: var(--status-danger, #da373c);
            }
            .dcr-popover-divider {
                height: 1px;
                background: var(--background-modifier-accent, rgba(255, 255, 255, 0.08));
                margin: 8px 0;
            }
            .dcr-peers-row {
                display: flex;
                gap: 5px;
                flex-wrap: wrap;
                margin-top: 6px;
                font-size: 11px;
                color: var(--text-muted, #949ba4);
            }
            .dcr-peer-chip {
                padding: 2px 6px;
                border-radius: 999px;
                background: rgba(78, 80, 88, 0.35);
            }
            .dcr-peer-chip.dcr-peer-on {
                background: rgba(35, 165, 90, 0.22);
                color: #57f287;
            }
            .dcr-peer-chip.dcr-peer-standby {
                background: rgba(240, 178, 50, 0.22);
                color: #ffd166;
            }
            .dcr-menu-separator {
                box-sizing: border-box;
                margin: 4px;
                border-bottom: 1px solid var(--background-modifier-accent, rgba(78, 80, 88, 0.48));
            }
            .dcr-menu-item {
                box-sizing: border-box;
                display: flex;
                align-items: center;
                justify-content: space-between;
                min-height: 32px;
                padding: 6px 8px;
                margin: 2px 0;
                border-radius: 4px;
                font-size: 14px;
                font-weight: 500;
                line-height: 18px;
                color: var(--interactive-normal, #dbdee1);
                cursor: pointer;
                user-select: none;
            }
            .dcr-menu-item:hover,
            .dcr-menu-item:focus {
                background-color: var(--brand-500, #5865f2);
                color: #ffffff;
                outline: none;
            }
            .dcr-menu-item-label {
                flex: 1 1 auto;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .dcr-menu-item-icon {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                margin-left: 8px;
                flex-shrink: 0;
            }
            .dcr-toast {
                position: fixed;
                bottom: 76px;
                left: 50%;
                transform: translateX(-50%);
                z-index: 10001;
                padding: 8px 14px;
                border-radius: 8px;
                background: rgba(17, 18, 20, 0.94);
                border: 1px solid rgba(255, 255, 255, 0.1);
                color: #f2f3f5;
                font-family: var(--font-primary, "gg sans", system-ui, sans-serif);
                font-size: 13px;
                font-weight: 500;
                box-shadow: 0 6px 20px rgba(0, 0, 0, 0.4);
                pointer-events: none;
                opacity: 0;
                transition: opacity 0.16s ease;
            }
            .dcr-toast.dcr-toast-visible {
                opacity: 1;
            }
        `;
        (document.head || document.documentElement).appendChild(style);
    }

    let toastTimer = null;
    function showToast(message, durationMs = 2400)
    {
        injectStyles();
        let toast = document.getElementById('dcr-toast');
        if (!toast)
        {
            toast = document.createElement('div');
            toast.id = 'dcr-toast';
            toast.className = 'dcr-toast';
            document.body.appendChild(toast);
        }
        toast.textContent = message;
        toast.classList.add('dcr-toast-visible');
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() =>
        {
            toast.classList.remove('dcr-toast-visible');
        }, durationMs);
    }
    //#endregion

    //#region Watchalong Sync Client (WebSocket + GM_xmlhttpRequest fallback)
    class WatchalongSyncClient
    {
        constructor(replayer)
        {
            this.replayer = replayer;
            this.clientId = `discord-${Math.random().toString(36).slice(2, 10)}`;
            this.hubId = null;
            this.active = false;
            this.sessionGen = 0;

            this.connected = false;
            this.transport = 'none'; // 'ws' | 'http' | 'none'
            this.syncEnabled = true;
            this.mpvConnected = false;
            this.mpvEnrolled = false;
            this.lastHubPaused = null;
            this.lastHubOrigin = null;
            this.lastHubActionUpdatedAtMs = null;
            this.clients = { discord: 0, twitch: 0, youtube: 0, mpv: 0 };

            this.ws = null;
            this.wsFailures = 0;
            this.reconnectAttempts = 0;
            this.lastSeq = 0;
            this.lastActionSeq = 0;
            this.pollingActive = false;
            this.activePollHandle = null;
            this.reconnectTimer = null;
            this.pingTimer = null;
            this.listeners = new Set();
        }

        onChange(cb)
        {
            this.listeners.add(cb);
            return () => this.listeners.delete(cb);
        }

        emitChange()
        {
            for (const cb of this.listeners)
            {
                try { cb(this); } catch { /* ignore */ }
            }
        }

        start()
        {
            if (this.active) return;
            this.active = true;
            this.sessionGen += 1;
            this.connect();
        }

        stop()
        {
            if (!this.active) return;
            this.active = false;
            this.sessionGen += 1;
            this.pollingActive = false;
            this._stopPing();
            if (this.reconnectTimer)
            {
                clearTimeout(this.reconnectTimer);
                this.reconnectTimer = null;
            }
            if (this.activePollHandle && typeof this.activePollHandle.abort === 'function')
            {
                try { this.activePollHandle.abort(); } catch { /* ignore */ }
            }
            this.activePollHandle = null;
            if (this.ws)
            {
                const oldWs = this.ws;
                this.ws = null;
                oldWs.onopen = oldWs.onmessage = oldWs.onclose = oldWs.onerror = null;
                try { oldWs.close(); } catch { /* ignore */ }
            }
            this._resetDisconnectState();
            this.emitChange();
        }

        _resetDisconnectState()
        {
            this.connected = false;
            this.transport = 'none';
            this.mpvConnected = false;
            this.mpvEnrolled = false;
            this.lastHubPaused = null;
            this.lastHubOrigin = null;
            this.lastHubActionUpdatedAtMs = null;
            this.clients = { discord: 0, twitch: 0, youtube: 0, mpv: 0 };
            this.hubId = null;
            this.lastSeq = 0;
            this.lastActionSeq = 0;
        }

        _nextBackoffMs(wasConnected)
        {
            if (wasConnected)
            {
                this.reconnectAttempts = 0;
                return 1500;
            }
            const delays = [3000, 5000, 10000, 15000, 20000];
            const idx = Math.min(this.reconnectAttempts, delays.length - 1);
            this.reconnectAttempts += 1;
            return delays[idx];
        }

        connect()
        {
            if (!this.active || this.pollingActive) return;
            if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING))
            {
                return;
            }
            if (this.reconnectTimer)
            {
                clearTimeout(this.reconnectTimer);
                this.reconnectTimer = null;
            }

            const gen = this.sessionGen;
            try
            {
                const ws = new WebSocket(`${SYNC_WS_URL}&id=${encodeURIComponent(this.clientId)}`);
                this.ws = ws;

                ws.onopen = () =>
                {
                    if (!this.active || gen !== this.sessionGen || this.ws !== ws)
                    {
                        try { ws.close(); } catch { /* ignore */ }
                        return;
                    }
                    this.wsFailures = 0;
                    this.reconnectAttempts = 0;
                    this.lastSeq = 0;
                    this.lastActionSeq = 0;
                    this.connected = true;
                    this.transport = 'ws';
                    info("Connected to Watchalong Sync hub via WebSocket");
                    this._sendWs({ type: 'hello', client: 'discord', clientId: this.clientId });
                    this._startPing();
                    this.emitChange();
                };

                ws.onmessage = (event) =>
                {
                    if (!this.active || gen !== this.sessionGen || this.ws !== ws) return;
                    try
                    {
                        const msg = JSON.parse(event.data);
                        this._handleHubMessage(msg);
                    }
                    catch { /* ignore */ }
                };

                ws.onclose = () =>
                {
                    if (this.ws !== ws) return;
                    const wasConnected = this.connected;
                    this.ws = null;
                    this._stopPing();
                    if (wasConnected)
                    {
                        this._resetDisconnectState();
                        this.emitChange();
                    }
                    if (!this.active || gen !== this.sessionGen) return;

                    this.wsFailures += 1;
                    if (this.wsFailures >= 2 && typeof GM_xmlhttpRequest === 'function')
                    {
                        this._tryHttpFallback(gen);
                    }
                    else
                    {
                        this._scheduleReconnect(this._nextBackoffMs(wasConnected), gen);
                    }
                };

                ws.onerror = () => { /* handled quietly in onclose */ };
            }
            catch
            {
                this.wsFailures += 1;
                if (typeof GM_xmlhttpRequest === 'function')
                {
                    this._tryHttpFallback(gen);
                }
                else
                {
                    this._scheduleReconnect(this._nextBackoffMs(false), gen);
                }
            }
        }

        _scheduleReconnect(delayMs, gen)
        {
            if (!this.active || gen !== this.sessionGen) return;
            if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
            this.reconnectTimer = setTimeout(() =>
            {
                this.reconnectTimer = null;
                if (this.active && gen === this.sessionGen)
                {
                    this.connect();
                }
            }, delayMs);
        }

        _startPing()
        {
            this._stopPing();
            this.pingTimer = setInterval(() =>
            {
                this._sendWs({ type: 'ping' });
            }, 20000);
        }

        _stopPing()
        {
            if (this.pingTimer)
            {
                clearInterval(this.pingTimer);
                this.pingTimer = null;
            }
        }

        _sendWs(payload)
        {
            if (this.ws && this.ws.readyState === WebSocket.OPEN)
            {
                try
                {
                    this.ws.send(JSON.stringify(payload));
                    return true;
                }
                catch
                {
                    return false;
                }
            }
            return false;
        }

        _gmRequest(method, path, bodyObj, trackAsPoll = false)
        {
            return new Promise((resolve, reject) =>
            {
                if (typeof GM_xmlhttpRequest !== 'function')
                {
                    reject(new Error('GM_xmlhttpRequest unavailable'));
                    return;
                }
                const handle = GM_xmlhttpRequest({
                    method,
                    url: `${SYNC_HTTP_BASE}${path}`,
                    headers: bodyObj ? { 'Content-Type': 'application/json' } : undefined,
                    data: bodyObj ? JSON.stringify(bodyObj) : undefined,
                    timeout: 30000,
                    onload: (res) =>
                    {
                        if (trackAsPoll && this.activePollHandle === handle) this.activePollHandle = null;
                        if (res.status >= 200 && res.status < 300)
                        {
                            try { resolve(JSON.parse(res.responseText)); }
                            catch (e) { reject(e); }
                        }
                        else
                        {
                            reject(new Error(`HTTP ${res.status}`));
                        }
                    },
                    onerror: () =>
                    {
                        if (trackAsPoll && this.activePollHandle === handle) this.activePollHandle = null;
                        reject(new Error('Network error'));
                    },
                    ontimeout: () =>
                    {
                        if (trackAsPoll && this.activePollHandle === handle) this.activePollHandle = null;
                        reject(new Error('Timeout'));
                    },
                    onabort: () =>
                    {
                        if (trackAsPoll && this.activePollHandle === handle) this.activePollHandle = null;
                        reject(new Error('Aborted'));
                    },
                });
                if (trackAsPoll)
                {
                    this.activePollHandle = handle;
                }
            });
        }

        async _tryHttpFallback(gen)
        {
            if (!this.active || gen !== this.sessionGen) return;
            try
            {
                const state = await this._gmRequest('GET', '/state');
                if (!this.active || gen !== this.sessionGen || (this.ws && this.ws.readyState === WebSocket.OPEN))
                {
                    return;
                }
                this.connected = true;
                this.transport = 'http';
                this.reconnectAttempts = 0;
                this.hubId = state.hubId || null;
                this.lastSeq = state.seq || 0;
                this.lastActionSeq = state.actionSeq || 0;
                this.syncEnabled = state.syncEnabled !== false;
                this.mpvConnected = Boolean(state.mpvConnected);
                this.mpvEnrolled = Boolean(state.mpvEnrolled);
                this.lastHubPaused = typeof state.paused === 'boolean' ? state.paused : null;
                this.lastHubOrigin = typeof state.origin === 'string' ? state.origin : null;
                this.lastHubActionUpdatedAtMs = typeof state.actionUpdatedAt === 'number' && Number.isFinite(state.actionUpdatedAt)
                    ? state.actionUpdatedAt * 1000
                    : null;
                this.clients = state.clients || this.clients;
                info("Connected to Watchalong Sync hub via HTTP long-poll fallback");
                this.emitChange();
                this._startHttpPollLoop(gen);
            }
            catch
            {
                if (!this.active || gen !== this.sessionGen) return;
                this.wsFailures = 0;
                this._scheduleReconnect(this._nextBackoffMs(false), gen);
            }
        }

        async _startHttpPollLoop(gen)
        {
            if (this.pollingActive || !this.active || gen !== this.sessionGen) return;
            this.pollingActive = true;
            try
            {
                while (this.pollingActive && this.active && gen === this.sessionGen)
                {
                    try
                    {
                        const hubParam = this.hubId ? `&hubId=${encodeURIComponent(this.hubId)}` : '';
                        const q = `/events?client=discord&id=${encodeURIComponent(this.clientId)}&since=${this.lastSeq}&actionSince=${this.lastActionSeq}${hubParam}&timeout=25`;
                        const msg = await this._gmRequest('GET', q, null, true);
                        if (!this.active || gen !== this.sessionGen) break;
                        this._handleHubMessage(msg);
                    }
                    catch
                    {
                        if (!this.active || gen !== this.sessionGen) break;
                        this.pollingActive = false;
                        this._resetDisconnectState();
                        this.wsFailures = 0;
                        this.emitChange();
                        this._scheduleReconnect(this._nextBackoffMs(false), gen);
                        break;
                    }
                }
            }
            finally
            {
                if (gen === this.sessionGen)
                {
                    this.pollingActive = false;
                }
            }
        }

        _applyMetaSnapshot(msg)
        {
            let changed = false;
            if (typeof msg.syncEnabled === 'boolean' && msg.syncEnabled !== this.syncEnabled)
            {
                this.syncEnabled = msg.syncEnabled;
                changed = true;
            }
            if (typeof msg.mpvConnected === 'boolean' && msg.mpvConnected !== this.mpvConnected)
            {
                this.mpvConnected = msg.mpvConnected;
                changed = true;
            }
            if (typeof msg.mpvEnrolled === 'boolean' && msg.mpvEnrolled !== this.mpvEnrolled)
            {
                this.mpvEnrolled = msg.mpvEnrolled;
                changed = true;
            }
            if (msg.clients && typeof msg.clients === 'object')
            {
                const prev = this.clients;
                const next = msg.clients;
                if (
                    prev.discord !== next.discord ||
                    prev.twitch !== next.twitch ||
                    prev.youtube !== next.youtube ||
                    prev.mpv !== next.mpv
                )
                {
                    this.clients = next;
                    changed = true;
                }
            }
            return changed;
        }

        _handleHubMessage(msg)
        {
            if (!msg || typeof msg !== 'object') return;

            // Detect hub restart or initial welcome handshake and reset cursors cleanly
            const isWelcome = msg.type === 'welcome';
            const hubRestarted = Boolean(msg.hubId && this.hubId && msg.hubId !== this.hubId);
            if (msg.hubId)
            {
                this.hubId = msg.hubId;
            }
            if (typeof msg.clientId === 'string' && msg.clientId)
            {
                this.clientId = msg.clientId;
            }

            const prevActionSeq = this.lastActionSeq;
            if (isWelcome || hubRestarted)
            {
                this.lastSeq = typeof msg.seq === 'number' ? msg.seq : 0;
                this.lastActionSeq = typeof msg.actionSeq === 'number' ? msg.actionSeq : 0;
            }
            else if (typeof msg.seq === 'number' && msg.seq > this.lastSeq)
            {
                this.lastSeq = msg.seq;
            }

            const metaChanged = this._applyMetaSnapshot(msg);

            const actionSeq = typeof msg.actionSeq === 'number' ? msg.actionSeq : 0;
            if (typeof msg.paused === 'boolean')
            {
                this.lastHubPaused = msg.paused;
            }
            if (typeof msg.origin === 'string' && msg.origin)
            {
                this.lastHubOrigin = msg.origin;
            }
            if (typeof msg.actionUpdatedAt === 'number' && Number.isFinite(msg.actionUpdatedAt))
            {
                this.lastHubActionUpdatedAtMs = msg.actionUpdatedAt * 1000;
            }
            else if (msg.apply && !isWelcome && actionSeq > prevActionSeq)
            {
                // Fallback for hubs that predate actionUpdatedAt: record only on real pause/play actions
                this.lastHubActionUpdatedAtMs = Date.now();
            }

            if (msg.apply && !isWelcome)
            {
                const isNewAction = actionSeq > this.lastActionSeq;
                if (isNewAction)
                {
                    this.lastActionSeq = actionSeq;
                }

                if (
                    isNewAction &&
                    typeof msg.paused === 'boolean' &&
                    msg.originClientId !== this.clientId &&
                    (this.syncEnabled || Boolean(msg.forced) || msg.origin === 'dashboard')
                )
                {
                    if (this.replayer.pendingHardJump)
                    {
                        this.replayer.onSyncEventDuringHardJump(msg.paused, msg.origin);
                    }
                    else if (msg.paused)
                    {
                        this.replayer.pause({ fromSync: true, origin: msg.origin });
                    }
                    else
                    {
                        this.replayer.resume({ fromSync: true, origin: msg.origin });
                    }
                }
            }

            if (metaChanged || isWelcome || hubRestarted)
            {
                this.emitChange();
            }
        }

        sendPaused(paused)
        {
            if (!this.connected || !this.syncEnabled) return;
            if (this.transport === 'ws')
            {
                this._sendWs({
                    type: 'set_paused',
                    paused: Boolean(paused),
                    origin: 'discord',
                });
            }
            else if (this.transport === 'http')
            {
                this._gmRequest('POST', '/state', {
                    paused: Boolean(paused),
                    origin: 'discord',
                    clientId: this.clientId,
                }).catch(() => { /* ignore */ });
            }
        }

        setSyncEnabled(enabled)
        {
            if (!this.connected) return;
            const next = Boolean(enabled);
            if (this.transport === 'ws')
            {
                this._sendWs({
                    type: 'set_sync',
                    syncEnabled: next,
                    origin: 'discord',
                });
            }
            else if (this.transport === 'http')
            {
                this._gmRequest('POST', '/sync', {
                    syncEnabled: next,
                    origin: 'discord',
                }).then((snap) =>
                {
                    // Update metadata only — never poison lastActionSeq from a non-action response
                    if (snap && this._applyMetaSnapshot(snap))
                    {
                        this.emitChange();
                    }
                }).catch(() => { /* ignore */ });
            }
        }

        setMpvSync(enrolled, play = false)
        {
            if (!this.connected) return;
            if (this.transport === 'ws')
            {
                this._sendWs({
                    type: 'set_mpv_sync',
                    enrolled: Boolean(enrolled),
                    play: Boolean(play),
                    origin: 'discord',
                });
            }
            else if (this.transport === 'http')
            {
                this._gmRequest('POST', '/mpv/sync', {
                    enrolled: Boolean(enrolled),
                    play: Boolean(play),
                    origin: 'discord',
                }).then((snap) =>
                {
                    // Let /events deliver the authoritative apply:true play event without poisoning lastActionSeq
                    if (snap && this._applyMetaSnapshot(snap))
                    {
                        this.emitChange();
                    }
                }).catch(() => { /* ignore */ });
            }
        }
    }
    //#endregion

    //#region DOM Helpers for Discord
    function isScrollable(el)
    {
        if (!el || el === document.body || el === document.documentElement) return false;
        const style = window.getComputedStyle(el);
        const overflowY = style.overflowY;
        return overflowY === 'scroll' || overflowY === 'auto';
    }

    function findScrollerForElement(element)
    {
        if (!element) return null;
        let cur = element.parentElement;
        while (cur && cur !== document.body)
        {
            if (isScrollable(cur))
            {
                return cur;
            }
            cur = cur.parentElement;
        }
        return null;
    }

    function isInsideSplitThread(element)
    {
        if (!element) return false;
        const main = element.closest('main');
        if (main) return false;
        const list = element.closest('ol[data-list-id="chat-messages"]');
        return Boolean(list);
    }

    function findChatScrollers()
    {
        const lists = Array.from(document.querySelectorAll('ol[data-list-id="chat-messages"]'));
        let mainScroller = null;
        let threadScroller = null;

        for (const list of lists)
        {
            const scroller = findScrollerForElement(list);
            if (!scroller) continue;
            if (list.closest('main'))
            {
                if (!mainScroller) mainScroller = scroller;
            }
            else
            {
                if (!threadScroller) threadScroller = scroller;
            }
        }

        if (!mainScroller && lists.length > 0)
        {
            mainScroller = findScrollerForElement(lists[0]);
        }
        if (!mainScroller)
        {
            mainScroller = getElementByXpath(MainChatXpath);
        }
        if (!threadScroller)
        {
            threadScroller = getElementByXpath(SplitChatXpath);
        }

        return { mainScroller, threadScroller };
    }

    function parseMessageElementId(msgId)
    {
        const match = String(msgId || '').match(/^chat-messages-(\d+)-(\d+)$/);
        if (!match) return null;
        try
        {
            return {
                channelId: match[1],
                messageId: match[2],
                snowflake: BigInt(match[2]),
            };
        }
        catch
        {
            return null;
        }
    }

    function extractChannelIdFromMessageId(msgId)
    {
        const parsed = parseMessageElementId(msgId);
        return parsed ? parsed.channelId : null;
    }

    function parseDiscordChannelPath(pathname)
    {
        const p = String(pathname || '');
        const threadMatch = p.match(/^\/channels\/(@me|\d+)\/(\d+)\/threads\/(\d+)(?:\/(\d+))?(?:\/|$)/);
        if (threadMatch)
        {
            return {
                guildId: threadMatch[1],
                channelId: threadMatch[2],
                threadId: threadMatch[3],
                messageId: threadMatch[4] || null,
                hasThreadSuffix: true,
            };
        }
        const match = p.match(/^\/channels\/(@me|\d+)\/(\d+)(?:\/(\d+))?(?:\/|$)/);
        if (!match) return null;
        return {
            guildId: match[1],
            channelId: match[2],
            threadId: null,
            messageId: match[3] || null,
            hasThreadSuffix: false,
        };
    }

    function timestampFromMessageElement(element)
    {
        if (!element) return null;
        const timeEl = element.querySelector('time[datetime]') || element.querySelector('time');
        if (timeEl)
        {
            const dt = timeEl.getAttribute('datetime');
            if (dt)
            {
                const d = new Date(dt);
                if (!Number.isNaN(d.getTime())) return d;
            }
        }
        const parsed = parseMessageElementId(element.id);
        if (parsed)
        {
            try
            {
                const ms = Number((parsed.snowflake >> 22n) + DISCORD_EPOCH);
                return new Date(ms);
            }
            catch { /* ignore */ }
        }
        return null;
    }

    function isMessageLi(el)
    {
        return Boolean(el && el.tagName === 'LI' && typeof el.id === 'string' && el.id.startsWith('chat-messages-'));
    }

    function isMessageInChatList(el)
    {
        if (!isMessageLi(el)) return false;
        if (el.closest('ol[data-list-id="chat-messages"]')) return true;
        return !document.querySelector('ol[data-list-id="chat-messages"]');
    }

    function escapeAttrSelectorValue(value)
    {
        return String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    }

    function findMessageInChatList(msgId, preferredScroller = null)
    {
        if (!msgId) return null;
        const safeId = escapeAttrSelectorValue(msgId);
        if (preferredScroller && preferredScroller.isConnected)
        {
            try
            {
                const scoped = preferredScroller.querySelector(`li[id="${safeId}"]`);
                if (isMessageInChatList(scoped)) return scoped;
            }
            catch { /* ignore invalid selector */ }
        }
        try
        {
            // Query inside chat-messages list first so duplicate IDs in Pinned/Search popouts never mask chat
            const inList = document.querySelector(`ol[data-list-id="chat-messages"] li[id="${safeId}"]`);
            if (isMessageInChatList(inList)) return inList;
        }
        catch { /* ignore */ }
        const byId = document.getElementById(msgId);
        if (isMessageInChatList(byId)) return byId;
        return null;
    }

    function getChannelMessagesInScroller(channelId, scroller = null)
    {
        if (!channelId) return [];
        const chatListSelector = `ol[data-list-id="chat-messages"] li[id^="chat-messages-${channelId}-"]`;
        const fallbackSelector = `li[id^="chat-messages-${channelId}-"]`;
        const root = (scroller && scroller.isConnected) ? scroller : document;

        let nodes = Array.from(root.querySelectorAll(chatListSelector));
        if (nodes.length === 0 && root !== document)
        {
            nodes = Array.from(document.querySelectorAll(chatListSelector));
        }
        if (nodes.length === 0 && !document.querySelector('ol[data-list-id="chat-messages"]'))
        {
            nodes = Array.from(root.querySelectorAll(fallbackSelector));
            if (nodes.length === 0 && root !== document)
            {
                nodes = Array.from(document.querySelectorAll(fallbackSelector));
            }
        }
        return nodes.filter(isMessageLi);
    }

    function getRenderedSnowflakeBounds(messages)
    {
        let first = null;
        let last = null;
        for (let i = 0; i < messages.length; i += 1)
        {
            const parsed = parseMessageElementId(messages[i].id);
            if (parsed)
            {
                first = parsed.snowflake;
                break;
            }
        }
        for (let i = messages.length - 1; i >= 0; i -= 1)
        {
            const parsed = parseMessageElementId(messages[i].id);
            if (parsed)
            {
                last = parsed.snowflake;
                break;
            }
        }
        return (first !== null && last !== null) ? { first, last } : null;
    }
    //#endregion

    //#region Chat Replay Controller Implementation
    class ChatReplayer
    {
        constructor()
        {
            this.state = 'idle'; // 'idle' | 'queued' | 'playing' | 'paused'
            this.replaySpeed = Number(loadSetting('replaySpeed', 1)) || 1;

            this.chatTimeStart = null;       // number (epoch ms)
            this.chatTimeCurrent = null;     // Date
            this.elapsedReplayMs = 0;        // virtual ms advanced since chatTimeStart
            this.lastTickPerfMs = null;      // performance.now() anchor while playing

            this.chatScroller = null;
            this.threadScroller = null;
            this.currentChatElement = null;
            this.currentChatId = null;
            this.currentChatChannelId = null;
            this.currentThreadElement = null;
            this.currentThreadId = null;
            this.currentThreadChannelId = null;
            this.lastStartedChatId = null;
            this.queuedHighlightEl = null;

            this.rafId = null;
            this.bgIntervalId = null;
            this.paneRestoreGen = { chat: 0, thread: 0 };
            this.restoringPanes = new Set();
            this.pendingVisibilityRestore = new Set();
            this.lastManualScrollInputAt = { chat: 0, thread: 0 };
            this._wpRequire = null;
            this._wpScannedModCount = 0;
            this._cachedJumpToMessage = undefined;
            this._speedChangedByUser = false;
            this._hardJumpAbortTimer = null;
            this._hardJumpInFlight = false;
            this._lastDispatchedRouteMsgId = null;
            this.pendingHardJump = this._consumePendingHardJump();
            this.stateListeners = new Set();

            log("Created ChatReplayer");
            this._setupScrollAndVisibilityListeners();
            this.sync = new WatchalongSyncClient(this);
            this.init();
        }

        _clearPendingHardJumpStorage()
        {
            this._hardJumpInFlight = false;
            if (this._hardJumpAbortTimer)
            {
                clearTimeout(this._hardJumpAbortTimer);
                this._hardJumpAbortTimer = null;
            }
            try
            {
                if (typeof sessionStorage !== 'undefined')
                {
                    sessionStorage.removeItem(HARD_JUMP_STORAGE_KEY);
                }
            }
            catch { /* ignore */ }
        }

        _consumePendingHardJump()
        {
            try
            {
                if (typeof sessionStorage === 'undefined') return null;
                const raw = sessionStorage.getItem(HARD_JUMP_STORAGE_KEY);
                if (!raw) return null;
                sessionStorage.removeItem(HARD_JUMP_STORAGE_KEY);
                const data = JSON.parse(raw);
                if (
                    !data ||
                    typeof data !== 'object' ||
                    typeof data.targetChatId !== 'string' ||
                    typeof data.channelId !== 'string' ||
                    typeof data.chatTimeStart !== 'number' ||
                    typeof data.elapsedReplayMs !== 'number' ||
                    typeof data.savedAtMs !== 'number'
                )
                {
                    return null;
                }
                const ageMs = Date.now() - data.savedAtMs;
                if (ageMs < 0 || ageMs > HARD_JUMP_TTL_MS)
                {
                    return null;
                }
                if (!this._isOnChannelRoute(data.channelId))
                {
                    return null;
                }
                return {
                    ...data,
                    pausedDuringReload: false,
                    resumedDuringReload: false,
                    pausedAtMs: null,
                    pausedTotalMs: 0,
                };
            }
            catch
            {
                return null;
            }
        }

        onSyncEventDuringHardJump(paused, origin)
        {
            const pending = this.pendingHardJump;
            if (!pending) return;
            if (paused)
            {
                if (!pending.pausedDuringReload)
                {
                    pending.pausedDuringReload = true;
                    pending.resumedDuringReload = false;
                    pending.pausedAtMs = Date.now();
                    log("Queued pause during hard-link reload", origin ? `(from ${origin})` : '');
                }
            }
            else
            {
                if (pending.pausedDuringReload && typeof pending.pausedAtMs === 'number')
                {
                    pending.pausedTotalMs = (pending.pausedTotalMs || 0) + Math.max(0, Date.now() - pending.pausedAtMs);
                }
                pending.pausedDuringReload = false;
                pending.resumedDuringReload = true;
                pending.pausedAtMs = null;
                log("Queued resume during hard-link reload", origin ? `(from ${origin})` : '');
            }
        }

        _getScrollPaneForTarget(target)
        {
            if (!target || typeof target.nodeType !== 'number') return null;
            const el = target.nodeType === 1 ? target : target.parentElement;
            if (!el || typeof el.closest !== 'function') return null;
            if (el.closest('#dcr-chatbar-controls') || el.closest('.dcr-popover'))
            {
                return null;
            }
            if (this.threadScroller && this.threadScroller.isConnected && this.threadScroller.contains(el))
            {
                return 'thread';
            }
            if (this.chatScroller && this.chatScroller.isConnected && this.chatScroller.contains(el))
            {
                return 'chat';
            }
            const list = el.closest('ol[data-list-id="chat-messages"]');
            if (list)
            {
                return list.closest('main') ? 'chat' : 'thread';
            }
            return null;
        }

        _setupScrollAndVisibilityListeners()
        {
            const markManualScroll = (e) =>
            {
                const pane = this._getScrollPaneForTarget(e.target);
                if (pane)
                {
                    this.lastManualScrollInputAt[pane] = performance.now();
                }
            };

            document.addEventListener('wheel', markManualScroll, { capture: true, passive: true });
            document.addEventListener('touchstart', markManualScroll, { capture: true, passive: true });
            // For pointerdown, only treat direct hits on the scroller element itself (scrollbar drag),
            // never ordinary clicks on messages to refocus the Discord window.
            document.addEventListener('pointerdown', (e) =>
            {
                const target = e.target;
                if (!target) return;
                if (this.chatScroller && this.chatScroller.isConnected && target === this.chatScroller)
                {
                    this.lastManualScrollInputAt.chat = performance.now();
                }
                else if (this.threadScroller && this.threadScroller.isConnected && target === this.threadScroller)
                {
                    this.lastManualScrollInputAt.thread = performance.now();
                }
            }, { capture: true, passive: true });
            document.addEventListener('keydown', (e) =>
            {
                if (
                    e.key === 'PageUp' ||
                    e.key === 'PageDown' ||
                    e.key === 'Home' ||
                    e.key === 'End' ||
                    e.key === 'ArrowUp' ||
                    e.key === 'ArrowDown'
                )
                {
                    const pane = this._getScrollPaneForTarget(e.target) || this._getScrollPaneForTarget(document.activeElement);
                    if (pane)
                    {
                        this.lastManualScrollInputAt[pane] = performance.now();
                    }
                }
            }, true);

            document.addEventListener('visibilitychange', () =>
            {
                if (!document.hidden && this.state === 'playing' && this.pendingVisibilityRestore.size > 0)
                {
                    const panes = Array.from(this.pendingVisibilityRestore);
                    this.pendingVisibilityRestore.clear();
                    for (const pane of panes)
                    {
                        this._restorePaneToMessage(pane);
                    }
                }
            });
        }

        onStateChange(cb)
        {
            this.stateListeners.add(cb);
            return () => this.stateListeners.delete(cb);
        }

        _emitState()
        {
            for (const cb of this.stateListeners)
            {
                try { cb(this); } catch { /* ignore */ }
            }
        }

        _clearQueuedHighlight()
        {
            if (this.queuedHighlightEl)
            {
                this.queuedHighlightEl.classList.remove('dcr-queued-message');
                this.queuedHighlightEl = null;
            }
            document.querySelectorAll('.dcr-queued-message').forEach((el) => el.classList.remove('dcr-queued-message'));
        }

        _setQueuedHighlight(el)
        {
            this._clearQueuedHighlight();
            if (el)
            {
                el.classList.add('dcr-queued-message');
                this.queuedHighlightEl = el;
            }
        }

        async init()
        {
            if (!isDiscordChatRoute())
            {
                return;
            }
            this.sync.start();

            if (this.pendingHardJump)
            {
                const payload = this.pendingHardJump;
                this._completePendingHardJump(payload).catch((err) =>
                {
                    warn("Error completing hard-link jump restore:", err);
                }).finally(() =>
                {
                    if (this.pendingHardJump === payload)
                    {
                        this.pendingHardJump = null;
                    }
                });
            }

            const pollDelay = this.pendingHardJump ? 150 : 1000;
            const maxAttempts = this.pendingHardJump ? 120 : 30;
            for (let i = 0; i < maxAttempts; i += 1)
            {
                if (this.initChatScroller())
                {
                    log("Initialised");
                    return;
                }
                await sleepAsync(pollDelay);
            }
        }

        async _completePendingHardJump(payload)
        {
            const deadline = Date.now() + 40000;
            let checks = 0;
            let targetEl = null;
            let bracketedSince = null;

            while (
                this.pendingHardJump === payload &&
                this.state === 'idle' &&
                this._isOnChannelRoute(payload.channelId) &&
                (checks < 3 || Date.now() < deadline)
            )
            {
                checks += 1;
                const scroller = this._resolvePaneScroller('chat');
                const exact = findMessageInChatList(payload.targetChatId, scroller);
                if (isMessageLi(exact))
                {
                    targetEl = exact;
                    break;
                }

                const bracketed = this._reanchorInChannel(payload.channelId, payload.targetChatId, scroller);
                if (isMessageLi(bracketed))
                {
                    if (bracketedSince === null)
                    {
                        bracketedSince = Date.now();
                    }
                    else if (Date.now() - bracketedSince >= 1200)
                    {
                        targetEl = bracketed;
                        break;
                    }
                }
                else
                {
                    bracketedSince = null;
                }

                await sleepAsync(100);
            }

            if (this.pendingHardJump !== payload || this.state !== 'idle')
            {
                return;
            }

            if (!isMessageLi(targetEl) || !targetEl.isConnected)
            {
                if (this._isOnChannelRoute(payload.channelId))
                {
                    showToast("Couldn't finish returning to paused message — re-queue to continue", 2800);
                }
                return;
            }

            let scroller = findScrollerForElement(targetEl) || this._resolvePaneScroller('chat');
            if (!scroller || !scroller.isConnected) return;

            // Align and wait for Discord's initial jump-to-message centering BEFORE mutating live replay fields
            let alignDelta = this._alignToMessage(scroller, targetEl, { preferInstant: true });
            const settleStartedAt = performance.now();
            await sleepAsync(200);
            if (
                this.pendingHardJump !== payload ||
                this.state !== 'idle' ||
                !this._isOnChannelRoute(payload.channelId)
            )
            {
                return;
            }

            if (this.lastManualScrollInputAt.chat < settleStartedAt)
            {
                const freshEl = findMessageInChatList(targetEl.id, scroller) || (targetEl.isConnected ? targetEl : null);
                const freshScroller = freshEl ? (findScrollerForElement(freshEl) || this._resolvePaneScroller('chat')) : scroller;
                if (isMessageLi(freshEl) && freshScroller && freshScroller.isConnected)
                {
                    targetEl = freshEl;
                    scroller = freshScroller;
                    alignDelta = this._alignToMessage(freshScroller, freshEl, { preferInstant: true });
                }
            }

            if (!isMessageLi(targetEl) || !targetEl.isConnected || !scroller || !scroller.isConnected)
            {
                return;
            }

            const hubPausedAfterSave = Boolean(
                this.sync.connected &&
                this.sync.lastHubPaused === true &&
                (this.sync.syncEnabled || this.sync.lastHubOrigin === 'dashboard') &&
                payload.syncHubId &&
                this.sync.hubId === payload.syncHubId &&
                typeof payload.syncActionSeq === 'number' &&
                this.sync.lastActionSeq > payload.syncActionSeq
            );
            const stayPaused = Boolean(
                payload.pausedDuringReload ||
                (hubPausedAfterSave && !payload.resumedDuringReload)
            );

            let endMs = Date.now();
            if (stayPaused)
            {
                if (typeof payload.pausedAtMs === 'number')
                {
                    endMs = payload.pausedAtMs;
                }
                else if (typeof this.sync.lastHubActionUpdatedAtMs === 'number')
                {
                    endMs = Math.max(payload.savedAtMs, Math.min(Date.now(), this.sync.lastHubActionUpdatedAtMs));
                }
                else
                {
                    endMs = payload.savedAtMs;
                }
            }

            const effectiveSpeed = (!this._speedChangedByUser && typeof payload.replaySpeed === 'number' && payload.replaySpeed > 0)
                ? payload.replaySpeed
                : this.replaySpeed;
            const activeReloadMs = Math.max(0, endMs - payload.savedAtMs - (payload.pausedTotalMs || 0));
            const reloadDeltaMs = Math.min(HARD_JUMP_TTL_MS, activeReloadMs) * effectiveSpeed;
            const nextElapsedMs = payload.elapsedReplayMs + reloadDeltaMs;
            const nextChatTime = new Date(payload.chatTimeStart + nextElapsedMs);

            // Clear anti-loop guard once the hard-linked message successfully mounted
            try
            {
                if (typeof sessionStorage !== 'undefined')
                {
                    sessionStorage.removeItem(HARD_JUMP_GUARD_KEY);
                }
            }
            catch { /* ignore */ }

            this.pendingHardJump = null;

            if (nextChatTime.getTime() >= Date.now())
            {
                log("Replay reached current time during hard-link reload");
                showToast("Chat replay reached live messages");
                this._emitState();
                return;
            }

            // Atomically commit replay state only after all abort and live-time checks pass
            this.replaySpeed = effectiveSpeed;
            this.chatScroller = scroller;
            this.currentChatElement = targetEl;
            this.currentChatId = targetEl.id;
            this.currentChatChannelId = payload.channelId;
            this.lastStartedChatId = targetEl.id;
            this.chatTimeStart = payload.chatTimeStart;
            this.elapsedReplayMs = nextElapsedMs;
            this.chatTimeCurrent = nextChatTime;

            const threadHint = payload.hadLinkedThread ? ' (re-link split thread if needed)' : '';

            if (stayPaused)
            {
                this.state = 'paused';
                this.lastTickPerfMs = null;
                log("Restored paused message after hard-link reload (staying paused)", targetEl.id);
                showToast(`Returned to paused message (paused)${threadHint}`, 2600);
                this._emitState();
                return;
            }

            const gen = (this.paneRestoreGen.chat || 0) + 1;
            this.paneRestoreGen.chat = gen;
            this.state = 'playing';
            this.lastTickPerfMs = performance.now();
            if (document.hidden || alignDelta === null)
            {
                this.pendingVisibilityRestore.add('chat');
            }
            this._startTimers();
            this.chatUpdateRoutine();
            if (this.state === 'playing' && this.currentChatId)
            {
                this._settleAlignmentOnce('chat', gen, this.currentChatId, 250);
                this._settleAlignmentOnce('chat', gen, this.currentChatId, 750);
            }
            log("Restored paused message after hard-link reload — replay resumed", targetEl.id);
            showToast(`Returned to paused message — replay resumed${threadHint}`, 2600);
            this._emitState();
        }

        initChatScroller()
        {
            const { mainScroller, threadScroller } = findChatScrollers();
            this.chatScroller = mainScroller;
            this.threadScroller = threadScroller;
            return Boolean(this.chatScroller);
        }

        getChatElement(link)
        {
            if (!link) return null;
            const cleaned = String(link).trim().split(/[?#]/)[0];
            if (cleaned.startsWith('chat-messages-'))
            {
                const byId = findMessageInChatList(cleaned);
                return isMessageLi(byId) ? byId : null;
            }
            const splits = cleaned.split('/').filter(Boolean);
            const id = splits[splits.length - 1];
            const channel = splits[splits.length - 2];
            if (!channel || !id)
            {
                error("Invalid chat link", link);
                return null;
            }
            const element = findMessageInChatList(`chat-messages-${channel}-${id}`);
            if (isMessageLi(element))
            {
                return element;
            }
            error("Chat element not found", link);
            return null;
        }

        getChatTime(element)
        {
            return timestampFromMessageElement(element);
        }

        getNextChat(element)
        {
            const list = element.closest('ol[data-list-id="chat-messages"]');
            let cur = element;
            let safety = 0;
            while (cur && safety < 500)
            {
                safety += 1;
                const sibling = cur.nextElementSibling;
                if (sibling)
                {
                    if (isMessageLi(sibling))
                    {
                        return sibling;
                    }
                    // Descend into wrapper divs (e.g. expanded blocked message groups)
                    if (sibling.querySelector)
                    {
                        const nested = sibling.querySelector('li[id^="chat-messages-"]');
                        if (isMessageLi(nested))
                        {
                            return nested;
                        }
                    }
                    cur = sibling;
                    continue;
                }
                // Climb out of any wrapper DIV inside the message list (even multi-message wrappers)
                if (cur.parentElement && cur.parentElement !== list && cur.parentElement.tagName === 'DIV')
                {
                    cur = cur.parentElement;
                    continue;
                }
                break;
            }
            return element;
        }

        _getScrollDeltaToChat(scroller, element)
        {
            if (!scroller || !element || !scroller.isConnected || !element.isConnected)
            {
                return null;
            }
            const scrollerRect = scroller.getBoundingClientRect();
            const elRect = element.getBoundingClientRect();
            if (scrollerRect.height <= 0 || elRect.height <= 0)
            {
                return null;
            }
            const targetBottom = scrollerRect.bottom - 30;
            return elRect.bottom - targetBottom;
        }

        scrollToChat(scroller, element, behavior = 'smooth')
        {
            if (!scroller || !element || !scroller.isConnected || !element.isConnected) return 0;
            const scrollerRect = scroller.getBoundingClientRect();
            const elRect = element.getBoundingClientRect();
            if (scrollerRect.height <= 0 || elRect.height <= 0) return 0;
            const targetBottom = scrollerRect.bottom - 30;
            const y = elRect.bottom - targetBottom;
            if (behavior === 'instant' || document.hidden)
            {
                scroller.scrollTop += y;
            }
            else
            {
                scroller.scrollBy({ behavior: 'smooth', top: y });
            }
            return y;
        }

        _alignToMessage(scroller, element, { preferInstant = false } = {})
        {
            const delta = this._getScrollDeltaToChat(scroller, element);
            if (delta === null) return null;
            if (Math.abs(delta) <= 2) return 0;
            const maxSmoothDistance = Math.max(scroller.clientHeight * 1.5, 900);
            const behavior = (preferInstant || document.hidden || Math.abs(delta) > maxSmoothDistance)
                ? 'instant'
                : 'smooth';
            this.scrollToChat(scroller, element, behavior);
            return delta;
        }

        _isOnChannelRoute(channelId)
        {
            if (!channelId) return false;
            const cid = String(channelId);
            const win = pageWindow || window;
            const pathname = (win && win.location && win.location.pathname) ? win.location.pathname : location.pathname;
            const route = parseDiscordChannelPath(pathname);
            if (route)
            {
                return route.channelId === cid || route.threadId === cid;
            }
            return pathname.includes(`/${cid}`);
        }

        _getPaneState(pane)
        {
            if (pane === 'thread')
            {
                return {
                    id: this.currentThreadId,
                    element: this.currentThreadElement,
                    channelId: this.currentThreadChannelId,
                    scroller: this.threadScroller,
                    setElement: (el, scroller) =>
                    {
                        this.currentThreadElement = el;
                        this.currentThreadId = el.id;
                        if (scroller) this.threadScroller = scroller;
                    },
                };
            }
            return {
                id: this.currentChatId,
                element: this.currentChatElement,
                channelId: this.currentChatChannelId,
                scroller: this.chatScroller,
                setElement: (el, scroller) =>
                {
                    this.currentChatElement = el;
                    this.currentChatId = el.id;
                    this.lastStartedChatId = el.id;
                    if (scroller) this.chatScroller = scroller;
                },
            };
        }

        _resolvePaneScroller(pane)
        {
            const cfg = this._getPaneState(pane);
            if (cfg.scroller && cfg.scroller.isConnected)
            {
                return cfg.scroller;
            }
            const { mainScroller, threadScroller } = findChatScrollers();
            const found = pane === 'thread' ? threadScroller : mainScroller;
            if (found && found.isConnected)
            {
                if (pane === 'thread') this.threadScroller = found;
                else this.chatScroller = found;
                return found;
            }
            return null;
        }

        _cancelPaneRestore(pane)
        {
            this.paneRestoreGen[pane] = (this.paneRestoreGen[pane] || 0) + 1;
            this.restoringPanes.delete(pane);
            this.pendingVisibilityRestore.delete(pane);
        }

        _cancelAllRestores()
        {
            this._cancelPaneRestore('chat');
            this._cancelPaneRestore('thread');
        }

        _isRestoreActive(pane, gen)
        {
            if (this.state !== 'playing' || this.paneRestoreGen[pane] !== gen)
            {
                return false;
            }
            if (pane === 'chat' && this.currentChatChannelId && !this._isOnChannelRoute(this.currentChatChannelId))
            {
                return false;
            }
            return true;
        }

        _restorePausedPosition()
        {
            if (this.currentChatId || this.currentChatElement)
            {
                this._restorePaneToMessage('chat');
            }
            if (this.currentThreadId || this.currentThreadElement)
            {
                this._restorePaneToMessage('thread');
            }
        }

        _isThreadScrollerShowingOtherChannel(scroller, expectedChannelId)
        {
            if (!scroller || !scroller.isConnected || !expectedChannelId) return false;
            const anyMsg = scroller.querySelector('ol[data-list-id="chat-messages"] li[id^="chat-messages-"]');
            if (!isMessageLi(anyMsg)) return false;
            const foundChannelId = extractChannelIdFromMessageId(anyMsg.id);
            return Boolean(foundChannelId && foundChannelId !== String(expectedChannelId));
        }

        _restorePaneToMessage(pane)
        {
            const cfg = this._getPaneState(pane);
            const targetId = cfg.id || (cfg.element ? cfg.element.id : null);
            const channelId = cfg.channelId || extractChannelIdFromMessageId(targetId);
            if (!targetId) return;

            // If user switched to a different channel while paused, do not restore
            if (pane === 'chat' && channelId && !this._isOnChannelRoute(channelId))
            {
                return;
            }
            if (pane === 'thread')
            {
                if (this.currentChatChannelId && !this._isOnChannelRoute(this.currentChatChannelId))
                {
                    return;
                }
                const liveThreadScroller = this._resolvePaneScroller('thread');
                if (!liveThreadScroller || !liveThreadScroller.isConnected)
                {
                    return;
                }
                if (this._isThreadScrollerShowingOtherChannel(liveThreadScroller, channelId))
                {
                    return;
                }
            }

            const gen = (this.paneRestoreGen[pane] || 0) + 1;
            this.paneRestoreGen[pane] = gen;
            this.restoringPanes.delete(pane);
            this.pendingVisibilityRestore.delete(pane);

            // Fast path: the paused message is still mounted in the DOM
            const targetEl = (cfg.element && cfg.element.isConnected)
                ? cfg.element
                : findMessageInChatList(targetId, cfg.scroller);

            if (isMessageLi(targetEl))
            {
                const scroller = findScrollerForElement(targetEl) || this._resolvePaneScroller(pane);
                if (scroller && scroller.isConnected)
                {
                    cfg.setElement(targetEl, scroller);
                    const delta = this._alignToMessage(scroller, targetEl, { preferInstant: false });
                    if (document.hidden || delta === null)
                    {
                        this.pendingVisibilityRestore.add(pane);
                        return;
                    }
                    const maxSmoothDistance = Math.max(scroller.clientHeight * 1.5, 900);
                    if (Math.abs(delta) > maxSmoothDistance)
                    {
                        this._settleAlignmentOnce(pane, gen, targetEl.id, 140);
                    }
                    return;
                }
            }

            // Slow path: user scrolled far enough that Discord's virtualized list unmounted the paused message
            this.restoringPanes.add(pane);
            this._restoreUnmountedPaneAsync(pane, gen, targetId, channelId).catch((err) =>
            {
                warn("Error restoring paused message position:", err);
            }).finally(() =>
            {
                if (this.paneRestoreGen[pane] === gen)
                {
                    this.restoringPanes.delete(pane);
                }
            });
        }

        async _settleAlignmentOnce(pane, gen, expectedId, delayMs)
        {
            const settleStartedAt = performance.now();
            await sleepAsync(delayMs);
            if (!this._isRestoreActive(pane, gen)) return;
            if ((this.lastManualScrollInputAt[pane] || 0) >= settleStartedAt) return;

            const cfg = this._getPaneState(pane);
            if (cfg.id !== expectedId) return;

            const el = (cfg.element && cfg.element.isConnected)
                ? cfg.element
                : findMessageInChatList(expectedId, cfg.scroller);
            if (!isMessageLi(el)) return;

            const scroller = findScrollerForElement(el) || this._resolvePaneScroller(pane);
            if (!scroller || !scroller.isConnected) return;

            const delta = this._getScrollDeltaToChat(scroller, el);
            if (delta !== null && Math.abs(delta) > 6)
            {
                cfg.setElement(el, scroller);
                this.scrollToChat(scroller, el, 'instant');
            }
        }

        _getDiscordWebpackRequire()
        {
            if (this._wpRequire && this._wpRequire.c)
            {
                return this._wpRequire;
            }
            try
            {
                const win = pageWindow || window;
                const rawWin = (win && win.wrappedJSObject) ? win.wrappedJSObject : win;
                const chunk = rawWin && rawWin.webpackChunkdiscord_app;
                if (!chunk || typeof chunk.push !== 'function')
                {
                    return null;
                }

                let wpRequire = null;
                const grabber = (req) =>
                {
                    wpRequire = (req && req.wrappedJSObject) ? req.wrappedJSObject : req;
                };
                const exportedGrabber = typeof exportFunction === 'function'
                    ? exportFunction(grabber, win)
                    : grabber;
                const chunkId = `dcr_${Math.random().toString(36).slice(2)}`;
                const payload = typeof cloneInto === 'function'
                    ? cloneInto([[chunkId], {}, null], win)
                    : [[chunkId], {}, null];
                payload[2] = exportedGrabber;

                chunk.push(payload);
                if (typeof chunk.pop === 'function')
                {
                    try
                    {
                        const last = chunk[chunk.length - 1];
                        if (Array.isArray(last) && Array.isArray(last[0]) && last[0][0] === chunkId)
                        {
                            chunk.pop();
                        }
                    }
                    catch { /* ignore */ }
                }

                if (wpRequire && wpRequire.c)
                {
                    this._wpRequire = wpRequire;
                    return wpRequire;
                }
            }
            catch
            {
                // Ignore sandbox/Xray/Discord-internal errors
            }
            return null;
        }

        _findDiscordJumpToMessage()
        {
            if (typeof this._cachedJumpToMessage === 'function')
            {
                return this._cachedJumpToMessage;
            }

            try
            {
                const win = pageWindow || window;
                const rawWin = (win && win.wrappedJSObject) ? win.wrappedJSObject : win;
                const wpRequire = this._getDiscordWebpackRequire();
                if (!wpRequire || !wpRequire.c)
                {
                    return null;
                }

                const modules = wpRequire.c;
                const modIds = Object.keys(modules);
                // Avoid re-scanning the entire cache on repeated misses unless new modules loaded
                if (this._cachedJumpToMessage === null && modIds.length === this._wpScannedModCount)
                {
                    return null;
                }
                this._wpScannedModCount = modIds.length;
                this._cachedJumpToMessage = null;

                const isUnsafeContainer = (obj) =>
                    !obj ||
                    (typeof obj !== 'object' && typeof obj !== 'function') ||
                    obj === win ||
                    obj === rawWin ||
                    obj === window ||
                    obj === document ||
                    Array.isArray(obj) ||
                    typeof obj.nodeType === 'number';

                const isMessageActions = (obj) =>
                {
                    if (isUnsafeContainer(obj)) return false;
                    try
                    {
                        if (!('jumpToMessage' in obj) || typeof obj.jumpToMessage !== 'function')
                        {
                            return false;
                        }
                        return (
                            typeof obj.fetchMessages === 'function' ||
                            typeof obj._sendMessage === 'function' ||
                            typeof obj.sendMessage === 'function' ||
                            typeof obj.deleteMessage === 'function'
                        );
                    }
                    catch
                    {
                        return false;
                    }
                };

                const commonKeys = ['default', 'A', 'Ay', 'Z', 'ZP'];

                for (const modId of modIds)
                {
                    let mod;
                    try { mod = modules[modId]; } catch { continue; }
                    if (!mod || !mod.exports) continue;

                    const exp = mod.exports;
                    if (isUnsafeContainer(exp)) continue;

                    if (isMessageActions(exp))
                    {
                        const target = exp;
                        this._cachedJumpToMessage = (args) => target.jumpToMessage(args);
                        return this._cachedJumpToMessage;
                    }

                    if (typeof exp === 'object')
                    {
                        const checked = new Set();
                        for (const key of commonKeys)
                        {
                            if (!Object.prototype.hasOwnProperty.call(exp, key)) continue;
                            checked.add(key);
                            let val;
                            try { val = exp[key]; } catch { continue; }
                            if (isMessageActions(val))
                            {
                                const target = val;
                                this._cachedJumpToMessage = (args) => target.jumpToMessage(args);
                                return this._cachedJumpToMessage;
                            }
                        }

                        let keys;
                        try { keys = Object.keys(exp); } catch { continue; }
                        for (const key of keys)
                        {
                            if (checked.has(key)) continue;
                            let val;
                            try { val = exp[key]; } catch { continue; }
                            if (isMessageActions(val))
                            {
                                const target = val;
                                this._cachedJumpToMessage = (args) => target.jumpToMessage(args);
                                return this._cachedJumpToMessage;
                            }
                        }
                    }
                }
            }
            catch
            {
                // Ignore sandbox/Xray/Discord-internal errors and use route/scroll/hard-link fallbacks
            }

            return this._cachedJumpToMessage || null;
        }

        async _waitForMessageMount(pane, gen, channelId, targetId, timeoutMs = 3000)
        {
            const deadline = Date.now() + timeoutMs;
            let checks = 0;
            let bracketedSince = null;

            while (this._isRestoreActive(pane, gen) && (checks < 3 || Date.now() < deadline))
            {
                checks += 1;
                const scroller = this._resolvePaneScroller(pane);
                const exact = findMessageInChatList(targetId, scroller);
                if (isMessageLi(exact))
                {
                    return exact;
                }

                const bracketed = this._reanchorInChannel(channelId, targetId, scroller);
                if (isMessageLi(bracketed))
                {
                    if (bracketedSince === null)
                    {
                        bracketedSince = Date.now();
                    }
                    else if (Date.now() - bracketedSince >= 250)
                    {
                        return bracketed;
                    }
                }
                else
                {
                    bracketedSince = null;
                }

                await sleepAsync(60);
            }

            return null;
        }

        async _tryDiscordInternalJump(pane, gen, channelId, messageId, targetId)
        {
            const jumpFn = this._findDiscordJumpToMessage();
            if (!jumpFn) return null;

            try
            {
                const win = pageWindow || window;
                const rawArgs = {
                    channelId: String(channelId),
                    messageId: String(messageId),
                    flash: false,
                    jumpType: 'INSTANT',
                };
                const safeArgs = typeof cloneInto === 'function' ? cloneInto(rawArgs, win) : rawArgs;
                const res = jumpFn(safeArgs);
                if (res && typeof res.catch === 'function')
                {
                    const noop = typeof exportFunction === 'function'
                        ? exportFunction(() => { /* handled by mount poll */ }, win)
                        : () => { /* handled by mount poll */ };
                    try { res.catch(noop); } catch { /* ignore cross-compartment rejection hook errors */ }
                }
            }
            catch
            {
                return null;
            }

            return this._waitForMessageMount(pane, gen, channelId, targetId, 3000);
        }

        _dispatchDiscordRoute(pathname)
        {
            const win = pageWindow || window;
            let idx;
            try
            {
                if (win.history && win.history.state && typeof win.history.state.idx === 'number')
                {
                    idx = win.history.state.idx;
                }
            }
            catch { /* ignore */ }

            const key = `dcr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
            const rawState = idx !== undefined ? { key, idx } : { key };
            const navState = typeof cloneInto === 'function' ? cloneInto(rawState, win) : rawState;

            win.history.replaceState(navState, '', pathname);

            const PopEventCtor = win.PopStateEvent || PopStateEvent;
            try
            {
                const eventInit = typeof cloneInto === 'function'
                    ? cloneInto({ state: rawState }, win)
                    : { state: navState };
                win.dispatchEvent(new PopEventCtor('popstate', eventInit));
            }
            catch
            {
                try
                {
                    const fallbackInit = typeof cloneInto === 'function'
                        ? cloneInto({ state: null }, win)
                        : { state: null };
                    win.dispatchEvent(new PopEventCtor('popstate', fallbackInit));
                }
                catch
                {
                    try { win.dispatchEvent(new PopEventCtor('popstate')); } catch { /* ignore */ }
                }
            }
        }

        _buildRoutePathsForChannel(route, channelId, messageId)
        {
            if (!route) return null;
            const cid = String(channelId);
            if (route.hasThreadSuffix)
            {
                if (route.threadId === cid)
                {
                    const basePath = `/channels/${route.guildId}/${route.channelId}/threads/${route.threadId}`;
                    return { basePath, targetPath: `${basePath}/${messageId}` };
                }
                // Parent channel while a split thread suffix is open in the URL — do not strip /threads/<id>
                return null;
            }
            if (route.channelId !== cid) return null;
            const basePath = `/channels/${route.guildId}/${cid}`;
            return { basePath, targetPath: `${basePath}/${messageId}` };
        }

        async _tryDiscordRouteJump(pane, gen, channelId, messageId, targetId)
        {
            const win = pageWindow || window;
            const loc = (win && win.location) ? win.location : location;
            const currentPath = loc.pathname || '';
            const originalUrl = `${currentPath}${loc.search || ''}${loc.hash || ''}`;
            let originalState = null;
            try { originalState = win.history ? win.history.state : null; } catch { /* ignore */ }

            const route = parseDiscordChannelPath(currentPath);
            const paths = this._buildRoutePathsForChannel(route, channelId, messageId);
            if (!paths)
            {
                return null;
            }

            const { basePath, targetPath } = paths;
            let modifiedUrl = false;
            let onBaseBounce = false;

            const rollbackUrl = () =>
            {
                if (!modifiedUrl) return;
                try
                {
                    const nowPath = ((win && win.location) ? win.location.pathname : location.pathname) || '';
                    if ((nowPath === targetPath || nowPath === basePath) && nowPath !== currentPath)
                    {
                        win.history.replaceState(originalState, '', originalUrl);
                    }
                }
                catch { /* ignore */ }
            };

            try
            {
                // If URL (or Discord's router from a prior interrupted jump) already points to this exact message,
                // bounce through basePath briefly so Discord's router observes a messageId param transition.
                if (route.messageId === String(messageId) || this._lastDispatchedRouteMsgId === String(messageId))
                {
                    this._dispatchDiscordRoute(basePath);
                    this._lastDispatchedRouteMsgId = null;
                    modifiedUrl = true;
                    onBaseBounce = true;
                    await sleepAsync(50);
                    if (!this._isRestoreActive(pane, gen))
                    {
                        if (onBaseBounce) rollbackUrl();
                        return null;
                    }
                }

                this._dispatchDiscordRoute(targetPath);
                this._lastDispatchedRouteMsgId = String(messageId);
                modifiedUrl = true;
                onBaseBounce = false;
            }
            catch
            {
                rollbackUrl();
                return null;
            }

            const mounted = await this._waitForMessageMount(pane, gen, channelId, targetId, 3000);
            if (mounted)
            {
                return mounted;
            }

            // Only roll back URL if the restore is still active (meaning Discord's router timed out/ignored it);
            // if aborted mid-flight while Discord's router already accepted targetPath, leave history consistent.
            if (this._isRestoreActive(pane, gen))
            {
                rollbackUrl();
                this._lastDispatchedRouteMsgId = null;
            }
            return null;
        }

        _canHardLinkJump(channelId, targetId)
        {
            if (document.hidden) return false;
            try
            {
                if (typeof sessionStorage === 'undefined') return false;
            }
            catch
            {
                return false;
            }

            const win = pageWindow || window;
            const currentPath = (win && win.location && win.location.pathname) ? win.location.pathname : location.pathname;
            const route = parseDiscordChannelPath(currentPath);
            if (!route) return false;
            const cid = String(channelId);
            if (route.channelId !== cid && route.threadId !== cid) return false;

            try
            {
                const rawGuard = sessionStorage.getItem(HARD_JUMP_GUARD_KEY);
                if (rawGuard)
                {
                    const guard = JSON.parse(rawGuard);
                    if (guard && guard.targetChatId === targetId && (Date.now() - guard.at) < HARD_JUMP_COOLDOWN_MS)
                    {
                        return false;
                    }
                }
            }
            catch { /* ignore */ }

            return true;
        }

        _triggerHardLinkJump(channelId, messageId, targetId)
        {
            if (!this._canHardLinkJump(channelId, targetId)) return false;
            const win = pageWindow || window;
            const currentPath = (win && win.location && win.location.pathname) ? win.location.pathname : location.pathname;
            const route = parseDiscordChannelPath(currentPath);
            if (!route) return false;

            const cid = String(channelId);
            const hardUrl = (route.hasThreadSuffix && route.threadId === cid)
                ? `/channels/${route.guildId}/${route.channelId}/threads/${route.threadId}/${messageId}`
                : `/channels/${route.guildId}/${cid}/${messageId}`;

            this._flushElapsed();

            const payload = {
                targetChatId: targetId,
                channelId: cid,
                guildId: route.guildId,
                messageId: String(messageId),
                chatTimeStart: this.chatTimeStart,
                elapsedReplayMs: this.elapsedReplayMs,
                replaySpeed: this.replaySpeed,
                savedAtMs: Date.now(),
                syncHubId: this.sync.connected ? this.sync.hubId : null,
                syncActionSeq: this.sync.connected ? this.sync.lastActionSeq : null,
                hadLinkedThread: Boolean(this.currentThreadId),
            };

            try
            {
                sessionStorage.setItem(HARD_JUMP_STORAGE_KEY, JSON.stringify(payload));
                sessionStorage.setItem(HARD_JUMP_GUARD_KEY, JSON.stringify({
                    targetChatId: targetId,
                    at: Date.now(),
                }));
            }
            catch
            {
                return false;
            }

            log("Hard-linking back to unloaded paused message:", hardUrl);
            showToast("Jumping back to paused message...", 2000);

            // Stop playback ticks while browser navigates so chatUpdateRoutine doesn't auto-pause
            // and wipe HARD_JUMP_STORAGE_KEY before page unload begins.
            this._hardJumpInFlight = true;
            this._stopTimers();

            // Safety cleanup in case browser beforeunload prompt cancels navigation (e.g. active voice call)
            if (this._hardJumpAbortTimer)
            {
                clearTimeout(this._hardJumpAbortTimer);
            }
            this._hardJumpAbortTimer = setTimeout(() =>
            {
                this._hardJumpAbortTimer = null;
                if (!this._hardJumpInFlight) return;
                this._hardJumpInFlight = false;
                this._clearPendingHardJumpStorage();
                if (this.state === 'playing' && this.currentChatId === targetId && !findMessageInChatList(targetId, this.chatScroller))
                {
                    this.pause({ fromSync: true });
                    showToast("Navigation cancelled — scroll closer or press Play to retry", 2600);
                }
            }, 4000);
            try
            {
                win.addEventListener('pagehide', () =>
                {
                    this._hardJumpInFlight = false;
                    if (this._hardJumpAbortTimer)
                    {
                        clearTimeout(this._hardJumpAbortTimer);
                        this._hardJumpAbortTimer = null;
                    }
                }, { once: true });
            }
            catch { /* ignore */ }

            try
            {
                const normalizedCurrent = currentPath.replace(/\/+$/, '');
                if (normalizedCurrent === hardUrl && typeof win.location.reload === 'function')
                {
                    win.location.reload();
                }
                else if (typeof win.location.assign === 'function')
                {
                    win.location.assign(hardUrl);
                }
                else
                {
                    win.location.href = hardUrl;
                }
                return true;
            }
            catch
            {
                this._hardJumpInFlight = false;
                this._clearPendingHardJumpStorage();
                this._startTimers();
                return false;
            }
        }

        async _seekScrollerToMessage(pane, gen, channelId, targetId, targetSnowflake, maxSteps = 25)
        {
            let consecutiveStalls = 0;

            for (let step = 0; step < maxSteps; step += 1)
            {
                if (!this._isRestoreActive(pane, gen)) return null;

                let scroller = this._resolvePaneScroller(pane);
                if (!scroller || !scroller.isConnected) return null;

                const exact = findMessageInChatList(targetId, scroller);
                if (isMessageLi(exact)) return exact;

                // If Discord is transiently showing loading skeletons after a jump attempt, wait briefly
                let messages = getChannelMessagesInScroller(channelId, scroller);
                let bounds = getRenderedSnowflakeBounds(messages);
                if (!bounds)
                {
                    const skelDeadline = Date.now() + 1500;
                    while (!bounds && this._isRestoreActive(pane, gen) && Date.now() < skelDeadline)
                    {
                        await sleepAsync(80);
                        if (!this._isRestoreActive(pane, gen)) return null;
                        scroller = this._resolvePaneScroller(pane);
                        if (!scroller || !scroller.isConnected) return null;
                        const found = findMessageInChatList(targetId, scroller);
                        if (isMessageLi(found)) return found;
                        messages = getChannelMessagesInScroller(channelId, scroller);
                        bounds = getRenderedSnowflakeBounds(messages);
                    }
                    if (!bounds) return null;
                }

                if (targetSnowflake >= bounds.first && targetSnowflake <= bounds.last)
                {
                    return findMessageInChatList(targetId, scroller) ||
                        this._reanchorInChannel(channelId, targetId, scroller);
                }

                const needOlder = targetSnowflake < bounds.first;
                const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
                if (needOlder)
                {
                    // If already near the top boundary, nudge far enough away to re-arm Discord's scroll loader
                    if (scroller.scrollTop <= 5 && maxScrollTop > 10)
                    {
                        const nudge = Math.min(Math.max(scroller.clientHeight, 1000), Math.floor(maxScrollTop * 0.6));
                        if (nudge > 5)
                        {
                            scroller.scrollTop = nudge;
                            await sleepAsync(80);
                            if (!this._isRestoreActive(pane, gen) || !scroller.isConnected) return null;
                        }
                    }
                    scroller.scrollTop = 0;
                }
                else
                {
                    if (maxScrollTop - scroller.scrollTop <= 5 && maxScrollTop > 10)
                    {
                        const nudge = Math.max(0, maxScrollTop - Math.min(Math.max(scroller.clientHeight, 1000), Math.floor(maxScrollTop * 0.6)));
                        if (nudge < maxScrollTop - 5)
                        {
                            scroller.scrollTop = nudge;
                            await sleepAsync(80);
                            if (!this._isRestoreActive(pane, gen) || !scroller.isConnected) return null;
                        }
                    }
                    scroller.scrollTop = scroller.scrollHeight;
                }

                let progressed = false;
                const stepDeadline = Date.now() + 2200;
                let waitChecks = 0;

                while (this._isRestoreActive(pane, gen) && (waitChecks < 3 || Date.now() < stepDeadline))
                {
                    waitChecks += 1;
                    await sleepAsync(75);
                    if (!this._isRestoreActive(pane, gen)) return null;

                    const curScroller = this._resolvePaneScroller(pane);
                    if (!curScroller || !curScroller.isConnected) return null;

                    const foundNow = findMessageInChatList(targetId, curScroller);
                    if (isMessageLi(foundNow)) return foundNow;

                    const nowMsgs = getChannelMessagesInScroller(channelId, curScroller);
                    const nowBounds = getRenderedSnowflakeBounds(nowMsgs);
                    if (!nowBounds) continue;

                    if (targetSnowflake >= nowBounds.first && targetSnowflake <= nowBounds.last)
                    {
                        return findMessageInChatList(targetId, curScroller) ||
                            this._reanchorInChannel(channelId, targetId, curScroller);
                    }

                    // Require actual leading-edge pagination progress (never count opposite-end virtualizer trims)
                    if (needOlder && nowBounds.first < bounds.first)
                    {
                        progressed = true;
                        break;
                    }
                    if (!needOlder && nowBounds.last > bounds.last)
                    {
                        progressed = true;
                        break;
                    }
                }

                if (progressed)
                {
                    consecutiveStalls = 0;
                }
                else
                {
                    consecutiveStalls += 1;
                    if (consecutiveStalls >= 2)
                    {
                        break;
                    }
                }
            }

            const finalScroller = this._resolvePaneScroller(pane);
            return findMessageInChatList(targetId, finalScroller) ||
                this._reanchorInChannel(channelId, targetId, finalScroller);
        }

        async _restoreUnmountedPaneAsync(pane, gen, targetId, channelId)
        {
            const parsed = parseMessageElementId(targetId);
            if (!parsed) return;

            let scroller = this._resolvePaneScroller(pane);
            let recovered = findMessageInChatList(targetId, scroller) ||
                this._reanchorInChannel(channelId, targetId, scroller);
            let usedJumpApi = false;

            // Tier 1A: For main chat pane, try Discord's internal MessageActions.jumpToMessage (zero reload).
            // Never invoke jumpToMessage for a split thread pane, as it navigates <main> away from the main channel.
            if (!recovered && pane === 'chat')
            {
                const internalResult = await this._tryDiscordInternalJump(pane, gen, channelId, parsed.messageId, targetId);
                if (!this._isRestoreActive(pane, gen)) return;
                if (internalResult)
                {
                    recovered = internalResult;
                    usedJumpApi = true;
                }
            }

            // Tier 1B: For main channel, try SPA route jump (/channels/<guild|@me>/<channel>/<msgId>)
            if (!recovered && pane === 'chat')
            {
                const jumpResult = await this._tryDiscordRouteJump(pane, gen, channelId, parsed.messageId, targetId);
                if (!this._isRestoreActive(pane, gen)) return;
                if (jumpResult)
                {
                    recovered = jumpResult;
                    usedJumpApi = true;
                }
            }

            // Tier 2: Incremental scroller seek (capped briefly when hard-link fallback is available for main chat)
            const canHardLink = pane === 'chat' && this._canHardLinkJump(channelId, targetId);
            if (!recovered)
            {
                const seekSteps = canHardLink ? 6 : 25;
                recovered = await this._seekScrollerToMessage(pane, gen, channelId, targetId, parsed.snowflake, seekSteps);
                if (!this._isRestoreActive(pane, gen)) return;
            }

            // Tier 3: Last-resort hard link to /channels/<guild|@me>/<channel>/<msgId> with sessionStorage handoff
            // Never reload a background tab — defer restoration to visibilitychange instead.
            if ((!isMessageLi(recovered) || !recovered.isConnected) && pane === 'chat' && this._isRestoreActive(pane, gen))
            {
                if (document.hidden)
                {
                    this.pendingVisibilityRestore.add(pane);
                    return;
                }
                if (this._triggerHardLinkJump(channelId, parsed.messageId, targetId))
                {
                    return;
                }
            }

            if (!isMessageLi(recovered) || !recovered.isConnected)
            {
                if (!this._isRestoreActive(pane, gen)) return;
                if (document.hidden)
                {
                    this.pendingVisibilityRestore.add(pane);
                    return;
                }
                const liveScroller = this._resolvePaneScroller(pane);
                if (pane === 'chat')
                {
                    this.pause({ fromSync: true });
                    showToast("Couldn't return to paused message — scroll closer or re-queue", 2800);
                }
                else if (liveScroller && liveScroller.isConnected && !this._isThreadScrollerShowingOtherChannel(liveScroller, channelId))
                {
                    showToast("Couldn't return split thread to paused message", 2400);
                }
                return;
            }

            scroller = findScrollerForElement(recovered) || this._resolvePaneScroller(pane);
            if (!scroller || !scroller.isConnected) return;

            const cfg = this._getPaneState(pane);
            cfg.setElement(recovered, scroller);
            const delta = this._alignToMessage(scroller, recovered, { preferInstant: true });
            if (document.hidden || delta === null)
            {
                this.pendingVisibilityRestore.add(pane);
            }

            // Re-align once after Discord's jump-to-message handler / virtualizer settles
            const settleDelay = usedJumpApi ? 180 : 120;
            const settleStartedAt = performance.now();
            await sleepAsync(settleDelay);
            if (!this._isRestoreActive(pane, gen)) return;

            if ((this.lastManualScrollInputAt[pane] || 0) < settleStartedAt)
            {
                const freshEl = findMessageInChatList(recovered.id, scroller) || (recovered.isConnected ? recovered : null);
                const freshScroller = freshEl ? (findScrollerForElement(freshEl) || this._resolvePaneScroller(pane)) : scroller;
                if (isMessageLi(freshEl) && freshScroller && freshScroller.isConnected)
                {
                    cfg.setElement(freshEl, freshScroller);
                    this._alignToMessage(freshScroller, freshEl, { preferInstant: true });
                }
            }

            if (this.paneRestoreGen[pane] === gen)
            {
                this.restoringPanes.delete(pane);
                this._flushElapsed();
                if (this.chatTimeCurrent && this.chatTimeCurrent.getTime() >= Date.now())
                {
                    log("Replay reached current time");
                    showToast("Chat replay reached live messages");
                    this.stopReplays();
                    return;
                }
                if (pane === 'chat')
                {
                    this.chatUpdateRoutine();
                }
                else
                {
                    this.threadUpdateRoutine();
                }
                if (usedJumpApi && this._isRestoreActive(pane, gen))
                {
                    const afterCfg = this._getPaneState(pane);
                    if (afterCfg.id)
                    {
                        this._settleAlignmentOnce(pane, gen, afterCfg.id, 200);
                        this._settleAlignmentOnce(pane, gen, afterCfg.id, 700);
                    }
                }
            }
        }

        queueStartFromElement(element, options = {})
        {
            return this.playFromElement(element, { ...options, queueOnly: true });
        }

        playFromElement(element, options = {})
        {
            if (!isMessageLi(element))
            {
                error("Invalid chat message element", element);
                return null;
            }

            const timeStart = this.getChatTime(element);
            if (!timeStart)
            {
                error("Could not determine timestamp for message", element.id);
                return null;
            }

            const speed = typeof options.speed === 'number' && options.speed > 0 ? options.speed : this.replaySpeed;
            const queueOnly = Boolean(options.queueOnly || options.startPaused);
            const scroller = findScrollerForElement(element);
            const inThread = isInsideSplitThread(element);
            const channelId = extractChannelIdFromMessageId(element.id);

            this.replaySpeed = speed;
            saveSetting('replaySpeed', speed);

            if (inThread)
            {
                this.pendingHardJump = null;
                this._clearPendingHardJumpStorage();
                this._cancelPaneRestore('thread');
                const hasMainActive = Boolean(this.currentChatId && this.state !== 'idle');
                this.threadScroller = scroller || this.threadScroller;
                this.currentThreadElement = element;
                this.currentThreadId = element.id;
                this.currentThreadChannelId = channelId;
                if (!this.lastStartedChatId)
                {
                    this.lastStartedChatId = element.id;
                }
                this.scrollToChat(this.threadScroller, element, 'smooth');

                if (hasMainActive)
                {
                    // Attach thread to existing main replay without resetting main clock or stopping playback
                    if (this.state === 'playing')
                    {
                        this._flushElapsed();
                    }
                    log("Attached split-thread replay alongside active main chat", { threadId: element.id });
                    showToast(`Thread linked to replay (${timeStart.toLocaleTimeString()})`);
                    this._emitState();
                    return { timeStart, speed, element };
                }

                // Thread-only standalone replay
                this.chatTimeStart = timeStart.getTime();
                this.elapsedReplayMs = 0;
                this.chatTimeCurrent = new Date(this.chatTimeStart);
            }
            else
            {
                this.pendingHardJump = null;
                this._clearPendingHardJumpStorage();
                this._cancelAllRestores();
                this.currentThreadElement = null;
                this.currentThreadId = null;
                this.currentThreadChannelId = null;
                this.chatScroller = scroller || this.chatScroller;
                this.currentChatElement = element;
                this.currentChatId = element.id;
                this.currentChatChannelId = channelId;
                this.lastStartedChatId = element.id;
                this.chatTimeStart = timeStart.getTime();
                this.elapsedReplayMs = 0;
                this.chatTimeCurrent = new Date(this.chatTimeStart);
                this.scrollToChat(this.chatScroller, element, 'smooth');
            }

            this._stopTimers();

            if (queueOnly)
            {
                this.state = 'queued';
                this.lastTickPerfMs = null;
                this._setQueuedHighlight(element);
                log("Queued replay start at", timeStart.toLocaleTimeString(), { inThread });
                showToast(`Queued start (${timeStart.toLocaleTimeString()}) — Hit Play on YouTube/Twitch to start`, 2800);
            }
            else
            {
                this._clearQueuedHighlight();
                this.state = 'playing';
                this.lastTickPerfMs = performance.now();
                this._startTimers();
                log("Started replay at", timeStart.toLocaleTimeString(), { speed, inThread });
                showToast(`Chat replay playing (${timeStart.toLocaleTimeString()})`);
                if (!options.fromSync)
                {
                    this.sync.sendPaused(false);
                }
            }

            this._emitState();
            return { timeStart, speed, element };
        }

        startReplays(chatLink, threadLink, speed = 1)
        {
            try
            {
                log("Replaying", { chatLink, threadLink, speed });
                const chatEl = this.getChatElement(chatLink);
                if (!chatEl) throw `Chat element not found ${chatLink}`;

                let threadEl = null;
                let threadScroller = null;
                if (threadLink)
                {
                    threadEl = this.getChatElement(threadLink);
                    if (!threadEl) throw `Thread element not found ${threadLink}`;
                    threadScroller = findScrollerForElement(threadEl) || this.threadScroller;
                    if (!threadScroller) throw "Thread split scrolling pane not found";
                }

                // Always cancel any stale thread restore before starting a new replay
                this._cancelPaneRestore('thread');
                if (!threadLink)
                {
                    this.currentThreadElement = null;
                    this.currentThreadId = null;
                    this.currentThreadChannelId = null;
                }

                const chatReplay = this.playFromElement(chatEl, { speed });
                if (!chatReplay) throw "Failed to start chat replay";

                if (threadEl)
                {
                    this._cancelPaneRestore('thread');
                    this.threadScroller = threadScroller;
                    this.currentThreadElement = threadEl;
                    this.currentThreadId = threadEl.id;
                    this.currentThreadChannelId = extractChannelIdFromMessageId(threadEl.id);
                    this.scrollToChat(this.threadScroller, threadEl, 'smooth');
                    return { chatReplay, threadReplay: { element: threadEl, timeStart: this.getChatTime(threadEl), speed } };
                }

                return { chatReplay };
            }
            catch (e)
            {
                error(e);
                return null;
            }
        }

        _flushElapsed()
        {
            if (this.state !== 'playing' || this.lastTickPerfMs === null || this.chatTimeStart === null)
            {
                return;
            }
            const now = performance.now();
            const dt = Math.max(0, now - this.lastTickPerfMs);
            this.lastTickPerfMs = now;
            this.elapsedReplayMs += dt * this.replaySpeed;
            this.chatTimeCurrent = new Date(this.chatTimeStart + this.elapsedReplayMs);
        }

        pause(options = {})
        {
            if (this.state !== 'playing')
            {
                return false;
            }
            this._flushElapsed();
            this._stopTimers();
            this.pendingHardJump = null;
            this._clearPendingHardJumpStorage();
            this._cancelAllRestores();
            this.lastTickPerfMs = null;
            this.state = 'paused';
            log("Paused replay at", this.chatTimeCurrent?.toLocaleTimeString(), options.origin ? `(from ${options.origin})` : '');
            if (options.fromSync && options.origin)
            {
                showToast(`Chat replay paused (from ${options.origin})`, 1600);
            }
            if (!options.fromSync)
            {
                this.sync.sendPaused(true);
            }
            this._emitState();
            return true;
        }

        resume(options = {})
        {
            if (this.state !== 'paused' && this.state !== 'queued')
            {
                return false;
            }
            if (this.chatTimeStart === null)
            {
                return false;
            }
            // Refuse to unpause synced peers or corrupt queued state while user is viewing another channel
            if (this.currentChatChannelId && !this._isOnChannelRoute(this.currentChatChannelId))
            {
                showToast("Switch back to the replay channel to resume", 2400);
                return false;
            }
            const wasQueued = this.state === 'queued';
            this._clearQueuedHighlight();
            this.state = 'playing';
            this.lastTickPerfMs = performance.now();
            this._restorePausedPosition();
            this._startTimers();

            const verb = wasQueued ? 'Started queued replay' : 'Resumed replay';
            log(verb, "at", this.chatTimeCurrent?.toLocaleTimeString(), options.origin ? `(from ${options.origin})` : '');
            if (options.fromSync && options.origin)
            {
                showToast(
                    wasQueued
                        ? `Chat replay started (from ${options.origin})`
                        : `Chat replay resumed (from ${options.origin})`,
                    1800
                );
            }
            if (!options.fromSync)
            {
                this.sync.sendPaused(false);
            }
            this._emitState();
            return true;
        }

        togglePause()
        {
            if (this.state === 'playing')
            {
                return this.pause();
            }
            if (this.state === 'paused' || this.state === 'queued')
            {
                return this.resume();
            }
            if (this.pendingHardJump)
            {
                showToast("Returning to paused message...", 1800);
                return false;
            }
            if (this.lastStartedChatId)
            {
                const el = findMessageInChatList(this.lastStartedChatId);
                if (isMessageLi(el))
                {
                    return Boolean(this.queueStartFromElement(el));
                }
            }
            showToast("Right-click a message → Queue Start first", 2600);
            return false;
        }

        stopReplays()
        {
            if (this.state === 'idle')
            {
                log("No replay is running");
            }
            this._stopTimers();
            this.pendingHardJump = null;
            this._clearPendingHardJumpStorage();
            this._cancelAllRestores();
            this._clearQueuedHighlight();
            this.state = 'idle';
            this.lastTickPerfMs = null;
            this.chatTimeStart = null;
            this.chatTimeCurrent = null;
            this.elapsedReplayMs = 0;
            this.currentChatElement = null;
            this.currentChatId = null;
            this.currentChatChannelId = null;
            this.currentThreadElement = null;
            this.currentThreadId = null;
            this.currentThreadChannelId = null;
            log("Replay Stopped");
            this._emitState();
        }

        setSpeed(speed)
        {
            const parsed = Number(speed);
            if (!Number.isFinite(parsed) || parsed <= 0) return;
            if (this.state === 'playing')
            {
                this._flushElapsed();
            }
            this._speedChangedByUser = true;
            this.replaySpeed = parsed;
            saveSetting('replaySpeed', parsed);
            log("Replay speed set to", parsed);
            this._emitState();
        }

        _startTimers()
        {
            this._stopTimers();
            const tick = () =>
            {
                if (this.state !== 'playing') return;
                this.update();
                if (this.state === 'playing')
                {
                    this.rafId = requestAnimationFrame(tick);
                }
            };
            this.rafId = requestAnimationFrame(tick);
            this.bgIntervalId = setInterval(() =>
            {
                if (this.state === 'playing')
                {
                    this.update();
                }
            }, 300);
        }

        _stopTimers()
        {
            if (this.rafId !== null)
            {
                cancelAnimationFrame(this.rafId);
                this.rafId = null;
            }
            if (this.bgIntervalId !== null)
            {
                clearInterval(this.bgIntervalId);
                this.bgIntervalId = null;
            }
        }

        _reanchorInChannel(channelId, targetId = null, scroller = null, { allowClockWindow = false } = {})
        {
            if (!channelId) return null;
            const candidates = getChannelMessagesInScroller(channelId, scroller);
            if (candidates.length === 0) return null;

            const parsedTarget = parseMessageElementId(targetId);
            if (parsedTarget)
            {
                const parsedCandidates = [];
                for (const li of candidates)
                {
                    const parsed = parseMessageElementId(li.id);
                    if (parsed)
                    {
                        parsedCandidates.push({ li, snowflake: parsed.snowflake });
                    }
                }
                if (parsedCandidates.length === 0) return null;

                const firstSnowflake = parsedCandidates[0].snowflake;
                const lastSnowflake = parsedCandidates[parsedCandidates.length - 1].snowflake;

                // Only re-anchor by snowflake when target lies inside the currently rendered window.
                if (parsedTarget.snowflake >= firstSnowflake && parsedTarget.snowflake <= lastSnowflake)
                {
                    let best = null;
                    for (const item of parsedCandidates)
                    {
                        if (item.snowflake <= parsedTarget.snowflake)
                        {
                            best = item.li;
                        }
                        else
                        {
                            break;
                        }
                    }
                    return best || parsedCandidates[0].li;
                }

                // During restore we strictly require the paused message's window; never overwrite with another window.
                if (!allowClockWindow)
                {
                    return null;
                }
            }

            if (!this.chatTimeCurrent) return null;
            const targetMs = this.chatTimeCurrent.getTime();
            const firstTime = this.getChatTime(candidates[0]);
            const lastTime = this.getChatTime(candidates[candidates.length - 1]);
            if (firstTime && targetMs < firstTime.getTime()) return null;
            if (lastTime && targetMs > lastTime.getTime()) return null;

            let best = null;
            for (const li of candidates)
            {
                const t = this.getChatTime(li);
                if (!t) continue;
                if (t.getTime() <= targetMs)
                {
                    best = li;
                }
                else
                {
                    break;
                }
            }
            return best || candidates[0];
        }

        _resolveConnectedElement(element, id, channelId, scroller = null)
        {
            if (element && element.isConnected) return element;
            if (id)
            {
                const found = findMessageInChatList(id, scroller);
                if (isMessageLi(found)) return found;
            }
            if (channelId)
            {
                const recovered = this._reanchorInChannel(channelId, id, scroller, { allowClockWindow: true });
                if (isMessageLi(recovered))
                {
                    warn("Re-anchored detached message element to", recovered.id);
                    return recovered;
                }
            }
            return null;
        }

        chatUpdateRoutine()
        {
            const current = this._resolveConnectedElement(
                this.currentChatElement,
                this.currentChatId,
                this.currentChatChannelId,
                this.chatScroller
            );
            if (!current)
            {
                // If user switched to a different channel, pause cleanly instead of silently stalling
                if (this.currentChatChannelId && !this._isOnChannelRoute(this.currentChatChannelId))
                {
                    this.pause({ fromSync: true });
                    showToast("Chat replay paused (switched channel)", 2400);
                    return;
                }
                if (document.hidden)
                {
                    this.pendingVisibilityRestore.add('chat');
                    return;
                }
                // Message was unloaded mid-playback (e.g. user clicked "Jump to Present" while playing);
                // pause cleanly keeping currentChatId intact so pressing Play jumps straight back.
                this.pause({ fromSync: true });
                showToast("Chat replay paused (scrolled out of view — press Play to return)", 2600);
                return;
            }
            this.currentChatElement = current;
            this.currentChatId = current.id;
            if (!this.chatScroller || !this.chatScroller.isConnected)
            {
                this.chatScroller = findScrollerForElement(current);
            }
            this.updateRoutine(
                () => this.currentChatElement,
                (value) =>
                {
                    this.currentChatElement = value;
                    this.currentChatId = value.id;
                    this.lastStartedChatId = value.id;
                    return value;
                },
                this.chatScroller
            );
        }

        threadUpdateRoutine()
        {
            const current = this._resolveConnectedElement(
                this.currentThreadElement,
                this.currentThreadId,
                this.currentThreadChannelId,
                this.threadScroller
            );
            if (!current) return;
            this.currentThreadElement = current;
            this.currentThreadId = current.id;
            if (!this.threadScroller || !this.threadScroller.isConnected)
            {
                this.threadScroller = findScrollerForElement(current);
            }
            this.updateRoutine(
                () => this.currentThreadElement,
                (value) =>
                {
                    this.currentThreadElement = value;
                    this.currentThreadId = value.id;
                    return value;
                },
                this.threadScroller
            );
        }

        updateRoutine(getter, setter, scroller)
        {
            if (!scroller) return;
            let lastAdvanced = null;
            let guard = 0;
            while (guard < 200)
            {
                guard += 1;
                const current = getter();
                if (!current) break;

                const nextElement = this.getNextChat(current);
                if (!isMessageLi(nextElement) || current === nextElement)
                {
                    break;
                }

                const nextTime = this.getChatTime(nextElement);
                if (!nextTime)
                {
                    setter(nextElement);
                    continue;
                }

                if (this.chatTimeCurrent.getTime() >= nextTime.getTime())
                {
                    setter(nextElement);
                    lastAdvanced = nextElement;
                    continue;
                }
                break;
            }

            if (lastAdvanced)
            {
                const behavior = document.hidden ? 'instant' : 'smooth';
                this.scrollToChat(scroller, lastAdvanced, behavior);
            }
        }

        update()
        {
            if (this.state !== 'playing')
            {
                return;
            }

            this._flushElapsed();

            if (this.chatTimeCurrent.getTime() >= Date.now())
            {
                log("Replay reached current time");
                showToast("Chat replay reached live messages");
                this.stopReplays();
                return;
            }

            if (!this.restoringPanes.has('chat') && (this.currentChatElement || this.currentChatId))
            {
                this.chatUpdateRoutine();
            }
            if (!this.restoringPanes.has('thread') && (this.currentThreadElement || this.currentThreadId))
            {
                this.threadUpdateRoutine();
            }
        }
    }
    //#endregion

    //#region UI: Chat Input Bar Pause Button (next to '+') & Message Context Menu ("Queue Start")
    class DiscordReplayUI
    {
        constructor(replayer)
        {
            this.replayer = replayer;
            this.lastContextMessage = null;
            this.popoverEl = null;
            this.popoverClockTimer = null;
            this.popoverRenderKey = '';
            this.pauseBtnEl = null;
            this.iconSlotEl = null;
            this.syncDotEl = null;
            this.lastIconType = null;
            this.mountScheduled = false;

            injectStyles();
            this._setupListeners();
            this._setupObserver();

            this.replayer.onStateChange(() => this._updatePauseButtonUI());
            this.replayer.sync.onChange(() => this._updatePauseButtonUI());

            this._syncRouteActivation();
            this._scheduleMount();
        }

        _syncRouteActivation()
        {
            if (isDiscordChatRoute())
            {
                this.replayer.sync.start();
            }
            else
            {
                this.replayer.sync.stop();
                this._closePopover();
                const existing = document.getElementById('dcr-chatbar-controls');
                if (existing) existing.remove();
            }
        }

        _setupListeners()
        {
            const captureMessage = (e) =>
            {
                const target = e.target;
                if (!(target instanceof Element)) return;
                // Keep captured message intact while interacting with an open menu
                if (target.closest('div[role="menu"]')) return;
                const msgLi = target.closest('li[id^="chat-messages-"]');
                if (msgLi)
                {
                    this.lastContextMessage = {
                        element: msgLi,
                        id: msgLi.id,
                        timestamp: Date.now(),
                    };
                }
                else
                {
                    // Clear stale capture when clicking Pinned/Search/Inbox/other UI outside chat messages
                    this.lastContextMessage = null;
                }
            };

            document.addEventListener('contextmenu', captureMessage, true);
            document.addEventListener('mousedown', captureMessage, true);

            document.addEventListener('mousedown', (e) =>
            {
                if (!this.popoverEl) return;
                const target = e.target;
                if (target instanceof Node && !this.popoverEl.contains(target) && (!this.pauseBtnEl || !this.pauseBtnEl.contains(target)))
                {
                    this._closePopover();
                }
            }, true);

            document.addEventListener('keydown', (e) =>
            {
                if (e.key === 'Escape' && this.popoverEl)
                {
                    this._closePopover();
                }
            }, true);
        }

        _setupObserver()
        {
            const observer = new MutationObserver((mutations) =>
            {
                let shouldCheckChatBar = false;
                for (const m of mutations)
                {
                    if (m.addedNodes.length === 0 && m.removedNodes.length === 0) continue;
                    // Ignore mutations caused purely by our own popover/toast
                    if (
                        m.target instanceof Element &&
                        (m.target.id === 'dcr-toast' || m.target.classList.contains('dcr-popover'))
                    )
                    {
                        continue;
                    }
                    shouldCheckChatBar = true;

                    for (const node of m.addedNodes)
                    {
                        if (!(node instanceof Element)) continue;
                        if (node.matches && node.matches('div[role="menu"]'))
                        {
                            this._maybeEnhanceContextMenu(node);
                        }
                        else if (node.querySelector)
                        {
                            const menu = node.querySelector('div[role="menu"]');
                            if (menu) this._maybeEnhanceContextMenu(menu);
                        }
                    }
                }
                if (shouldCheckChatBar)
                {
                    this._scheduleMount();
                }
            });

            const startObserving = () =>
            {
                if (!document.body)
                {
                    setTimeout(startObserving, 250);
                    return;
                }
                observer.observe(document.body, { childList: true, subtree: true });
                this._scheduleMount();
            };
            startObserving();
        }

        _scheduleMount()
        {
            if (this.mountScheduled) return;
            this.mountScheduled = true;
            requestAnimationFrame(() =>
            {
                this.mountScheduled = false;
                this._syncRouteActivation();
                if (isDiscordChatRoute())
                {
                    this._ensureChatBarButton();
                }
            });
        }

        _findAttachAnchor()
        {
            if (!isDiscordChatRoute()) return null;

            // Strictly pick the bottom channel chat <form> inside <main>, never inline message-edit forms inside <li>
            const mainEl = document.querySelector('main');
            const mainForms = mainEl ? Array.from(mainEl.querySelectorAll('form')) : [];
            const mainForm = mainForms.find((f) =>
                !f.closest('li[id^="chat-messages-"]') &&
                Boolean(f.querySelector('[class*="channelTextArea"], [class*="attachWrapper"], div[role="textbox"][contenteditable="true"]'))
            );

            if (mainForm)
            {
                const attachWrapper = mainForm.querySelector('[class*="attachWrapper"]');
                if (attachWrapper && attachWrapper.parentElement && !attachWrapper.closest('#dcr-chatbar-controls'))
                {
                    return { anchor: attachWrapper, mode: 'afterend', floating: false };
                }

                const attachBtn = mainForm.querySelector('button[class*="attachButton"]');
                if (attachBtn && attachBtn.parentElement && !attachBtn.closest('#dcr-chatbar-controls'))
                {
                    const wrapper = attachBtn.parentElement;
                    if (wrapper.children.length === 1 && wrapper.parentElement && wrapper.parentElement.querySelector('[role="textbox"]'))
                    {
                        return { anchor: wrapper, mode: 'afterend', floating: false };
                    }
                    return { anchor: attachBtn, mode: 'afterend', floating: false };
                }

                const textbox = mainForm.querySelector('div[role="textbox"][contenteditable="true"]');
                if (textbox)
                {
                    let row = textbox.parentElement;
                    while (row && row !== mainForm)
                    {
                        // Exclude our own injected button so we never anchor onto ourselves
                        const btn = Array.from(row.querySelectorAll('button')).find((b) =>
                            !b.closest('#dcr-chatbar-controls') &&
                            Boolean(b.compareDocumentPosition(textbox) & Node.DOCUMENT_POSITION_FOLLOWING)
                        );
                        if (btn)
                        {
                            let topChild = btn;
                            while (topChild.parentElement && topChild.parentElement !== row)
                            {
                                topChild = topChild.parentElement;
                            }
                            if (topChild.id !== 'dcr-chatbar-controls')
                            {
                                return { anchor: topChild, mode: 'afterend', floating: false };
                            }
                        }
                        row = row.parentElement;
                    }
                }

                const fallbackBar = mainForm.querySelector('[class*="inner_"]') ||
                    mainForm.querySelector('[class*="scrollableContainer"]') ||
                    mainForm.querySelector('[class*="channelTextArea"]') ||
                    mainForm;
                if (fallbackBar && !fallbackBar.closest('#dcr-chatbar-controls'))
                {
                    return { anchor: fallbackBar, mode: 'afterbegin', floating: false };
                }
            }

            // Read-only channel fallback: <main> has chat messages but no writable <form>
            if (mainEl && mainEl.querySelector('ol[data-list-id="chat-messages"]'))
            {
                const roBar = mainEl.querySelector('[class*="channelBottomBarArea"]') ||
                    mainEl.querySelector('[class*="channelTextArea"]');
                if (roBar && !roBar.closest('#dcr-chatbar-controls'))
                {
                    return { anchor: roBar, mode: 'afterbegin', floating: false };
                }
                return { anchor: mainEl, mode: 'beforeend', floating: true };
            }

            return null;
        }

        _ensureChatBarButton()
        {
            const found = this._findAttachAnchor();
            const existing = document.getElementById('dcr-chatbar-controls');

            if (!found)
            {
                if (existing) existing.remove();
                this._closePopover();
                return;
            }

            // Never anchor onto our own container or its descendants
            if (existing && (found.anchor === existing || existing.contains(found.anchor)))
            {
                return;
            }

            if (existing)
            {
                const alreadyInPlace =
                    (found.mode === 'afterend' && found.anchor.nextElementSibling === existing) ||
                    (found.mode === 'afterbegin' && found.anchor.firstElementChild === existing) ||
                    (found.mode === 'beforeend' && found.anchor.lastElementChild === existing);

                if (alreadyInPlace)
                {
                    existing.classList.toggle('dcr-floating-readonly', Boolean(found.floating));
                    return;
                }
                existing.remove();
            }

            const wrapper = document.createElement('div');
            wrapper.id = 'dcr-chatbar-controls';
            wrapper.className = 'dcr-chatbar-controls' + (found.floating ? ' dcr-floating-readonly' : '');

            const btn = document.createElement('button');
            btn.id = 'dcr-pause-btn';
            btn.type = 'button';
            btn.className = 'dcr-pause-btn dcr-state-idle';
            btn.setAttribute('aria-label', 'Pause or Resume Chat Replay');

            const iconSlot = document.createElement('span');
            iconSlot.className = 'dcr-icon-slot';
            iconSlot.innerHTML = ICON_PAUSE;

            const dot = document.createElement('span');
            dot.className = 'dcr-sync-dot';

            btn.appendChild(iconSlot);
            btn.appendChild(dot);

            btn.addEventListener('click', (e) =>
            {
                e.preventDefault();
                e.stopPropagation();
                if (e.shiftKey)
                {
                    this.replayer.stopReplays();
                    showToast('Chat replay stopped');
                    return;
                }
                this.replayer.togglePause();
            });

            btn.addEventListener('contextmenu', (e) =>
            {
                e.preventDefault();
                e.stopPropagation();
                this._togglePopover(btn);
            });

            btn.addEventListener('mouseenter', () =>
            {
                this._updateButtonTooltip();
            });

            wrapper.appendChild(btn);
            found.anchor.insertAdjacentElement(found.mode, wrapper);

            this.pauseBtnEl = btn;
            this.iconSlotEl = iconSlot;
            this.syncDotEl = dot;
            this.lastIconType = 'pause';
            this._updatePauseButtonUI();
        }

        _updateButtonTooltip()
        {
            if (!this.pauseBtnEl || !this.pauseBtnEl.isConnected) return;
            const state = this.replayer.state;
            const sync = this.replayer.sync;
            if (state === 'playing')
            {
                this.replayer._flushElapsed();
            }
            const timeStr = this.replayer.chatTimeCurrent ? this.replayer.chatTimeCurrent.toLocaleTimeString() : null;
            const mpvLabel = !sync.mpvConnected ? '–' : (sync.mpvEnrolled ? '✓' : 'standby');
            const syncStr = sync.connected
                ? `Sync: ${sync.syncEnabled ? 'ON' : 'OFF'} (YT:${sync.clients.youtube ? '✓' : '–'} Twitch:${sync.clients.twitch ? '✓' : '–'} MPV:${mpvLabel})`
                : 'Sync hub: offline';

            if (state === 'playing')
            {
                this.pauseBtnEl.title = `Pause Chat Replay (${timeStr}, ${this.replayer.replaySpeed}x)\n${syncStr}\nClick: Pause • Shift+Click: Stop • Right-click: Menu`;
                this.pauseBtnEl.setAttribute('aria-label', 'Pause Chat Replay');
            }
            else if (state === 'queued')
            {
                this.pauseBtnEl.title = `Queued Start at ${timeStr}\nHit Play on YouTube/Twitch (or click here) to start\n${syncStr}\nShift+Click: Cancel • Right-click: Menu`;
                this.pauseBtnEl.setAttribute('aria-label', 'Start Queued Chat Replay');
            }
            else if (state === 'paused')
            {
                this.pauseBtnEl.title = `Resume Chat Replay (Paused at ${timeStr})\n${syncStr}\nClick: Resume • Shift+Click: Stop • Right-click: Menu`;
                this.pauseBtnEl.setAttribute('aria-label', 'Resume Chat Replay');
            }
            else
            {
                this.pauseBtnEl.title = `Chat Replay (Idle) — Right-click a message → Queue Start\n${syncStr}\nRight-click button: Options & Sync`;
                this.pauseBtnEl.setAttribute('aria-label', 'Chat Replay Controls');
            }
        }

        _updatePauseButtonUI()
        {
            if (!this.pauseBtnEl || !this.pauseBtnEl.isConnected)
            {
                this._closePopover();
                return;
            }

            const state = this.replayer.state;
            const sync = this.replayer.sync;

            this.pauseBtnEl.classList.remove('dcr-state-idle', 'dcr-state-queued', 'dcr-state-playing', 'dcr-state-paused');
            this.pauseBtnEl.classList.add(`dcr-state-${state}`);

            const desiredIcon = (state === 'paused' || state === 'queued') ? 'play' : 'pause';
            if (this.iconSlotEl && desiredIcon !== this.lastIconType)
            {
                this.iconSlotEl.innerHTML = desiredIcon === 'play' ? ICON_PLAY : ICON_PAUSE;
                this.lastIconType = desiredIcon;
            }

            if (this.syncDotEl)
            {
                this.syncDotEl.className = 'dcr-sync-dot';
                if (sync.connected)
                {
                    this.syncDotEl.classList.add(sync.syncEnabled ? 'dcr-sync-on' : 'dcr-sync-off');
                }
            }

            this._updateButtonTooltip();

            if (this.popoverEl)
            {
                this._renderPopoverContent();
            }
        }

        _positionPopover(anchorBtn)
        {
            if (!this.popoverEl || !anchorBtn || !anchorBtn.isConnected) return;
            const rect = anchorBtn.getBoundingClientRect();
            const popRect = this.popoverEl.getBoundingClientRect();
            const left = Math.max(8, Math.min(rect.left, window.innerWidth - popRect.width - 8));
            const top = Math.max(8, rect.top - popRect.height - 10);
            this.popoverEl.style.left = `${left}px`;
            this.popoverEl.style.top = `${top}px`;
        }

        _togglePopover(anchorBtn)
        {
            if (this.popoverEl)
            {
                this._closePopover();
                return;
            }
            const pop = document.createElement('div');
            pop.className = 'dcr-popover';
            document.body.appendChild(pop);
            this.popoverEl = pop;
            this.popoverRenderKey = '';
            this._renderPopoverContent();
            this._positionPopover(anchorBtn);

            // Smooth 1s clock update inside popover without rebuilding button DOM
            this.popoverClockTimer = setInterval(() =>
            {
                if (!this.popoverEl || !this.pauseBtnEl || !this.pauseBtnEl.isConnected)
                {
                    this._closePopover();
                    return;
                }
                if (this.replayer.state === 'playing')
                {
                    this.replayer._flushElapsed();
                    const timeEl = this.popoverEl.querySelector('.dcr-popover-time');
                    if (timeEl && this.replayer.chatTimeCurrent)
                    {
                        timeEl.textContent = `Replay clock: ${this.replayer.chatTimeCurrent.toLocaleString()}`;
                    }
                }
            }, 1000);
        }

        _closePopover()
        {
            if (this.popoverClockTimer)
            {
                clearInterval(this.popoverClockTimer);
                this.popoverClockTimer = null;
            }
            if (this.popoverEl)
            {
                this.popoverEl.remove();
                this.popoverEl = null;
            }
            this.popoverRenderKey = '';
        }

        _renderPopoverContent()
        {
            if (!this.popoverEl) return;
            const r = this.replayer;
            const s = r.sync;
            const canRequeue = r.state === 'idle' && Boolean(r.lastStartedChatId && findMessageInChatList(r.lastStartedChatId));

            const renderKey = JSON.stringify([
                r.state,
                r.replaySpeed,
                canRequeue,
                s.connected,
                s.syncEnabled,
                s.mpvConnected,
                s.mpvEnrolled,
                s.clients.youtube,
                s.clients.twitch,
            ]);
            if (renderKey === this.popoverRenderKey)
            {
                const timeEl = this.popoverEl.querySelector('.dcr-popover-time');
                if (timeEl && r.chatTimeCurrent)
                {
                    timeEl.textContent = r.state === 'queued'
                        ? `Queued start: ${r.chatTimeCurrent.toLocaleString()}`
                        : `Replay clock: ${r.chatTimeCurrent.toLocaleString()}`;
                }
                return;
            }
            this.popoverRenderKey = renderKey;

            const stateLabel = r.state.charAt(0).toUpperCase() + r.state.slice(1);
            const timeText = r.chatTimeCurrent
                ? (r.state === 'queued'
                    ? `Queued start: ${r.chatTimeCurrent.toLocaleString()}`
                    : `Replay clock: ${r.chatTimeCurrent.toLocaleString()}`)
                : 'Right-click any message → Queue Start';

            let primaryLabel = 'Resume';
            let primaryDisabled = false;
            if (r.state === 'playing') primaryLabel = 'Pause';
            else if (r.state === 'queued') primaryLabel = 'Start Now';
            else if (r.state === 'idle')
            {
                primaryLabel = canRequeue ? 'Re-queue Last' : 'No Start Queued';
                primaryDisabled = !canRequeue;
            }

            const speeds = [0.5, 1, 1.25, 1.5, 2];
            const speedBtns = speeds.map((sp) =>
                `<button type="button" class="dcr-popover-btn${r.replaySpeed === sp ? ' dcr-active' : ''}" data-dcr-speed="${sp}">${sp}x</button>`
            ).join('');

            const mpvChipClass = !s.mpvConnected ? '' : (s.mpvEnrolled ? ' dcr-peer-on' : ' dcr-peer-standby');
            const mpvChipText = !s.mpvConnected ? 'MPV –' : (s.mpvEnrolled ? 'MPV ✓' : 'MPV standby');

            const mpvBtnHtml = s.mpvConnected
                ? `<div class="dcr-popover-row" style="margin-bottom:4px;">
                        <button type="button" class="dcr-popover-btn${s.mpvEnrolled ? '' : ' dcr-amber'}" data-dcr-action="toggle-mpv">
                            ${s.mpvEnrolled ? 'Detach MPV from Sync' : 'MPV: Play &amp; Join Sync'}
                        </button>
                   </div>`
                : '';

            const syncSection = s.connected
                ? `
                    <div class="dcr-popover-row" style="margin-bottom:6px;">
                        <button type="button" class="dcr-popover-btn${s.syncEnabled ? ' dcr-active' : ''}" data-dcr-action="toggle-sync">
                            Watchalong Sync: ${s.syncEnabled ? 'ON' : 'OFF'}
                        </button>
                    </div>
                    ${mpvBtnHtml}
                    <div class="dcr-peers-row">
                        <span class="dcr-peer-chip${s.clients.youtube ? ' dcr-peer-on' : ''}">YouTube ${s.clients.youtube ? '✓' : '–'}</span>
                        <span class="dcr-peer-chip${s.clients.twitch ? ' dcr-peer-on' : ''}">Twitch ${s.clients.twitch ? '✓' : '–'}</span>
                        <span class="dcr-peer-chip${mpvChipClass}">${mpvChipText}</span>
                    </div>
                `
                : `<div style="font-size:11px;color:var(--text-muted,#949ba4);">Watchalong Sync hub offline (start <code>watchalong_sync.py</code> to link YouTube, Twitch &amp; MPV)</div>`;

            this.popoverEl.innerHTML = `
                <div class="dcr-popover-title">
                    <span>Chat Replay</span>
                    <span>${stateLabel}</span>
                </div>
                <div class="dcr-popover-time">${timeText}</div>
                <div class="dcr-popover-row">
                    <button type="button" class="dcr-popover-btn" data-dcr-action="toggle-pause"${primaryDisabled ? ' disabled' : ''}>${primaryLabel}</button>
                    <button type="button" class="dcr-popover-btn dcr-danger" data-dcr-action="stop"${r.state === 'idle' ? ' disabled' : ''}>Stop</button>
                </div>
                <div class="dcr-popover-row">${speedBtns}</div>
                <div class="dcr-popover-divider"></div>
                ${syncSection}
            `;

            this.popoverEl.querySelectorAll('[data-dcr-action]').forEach((el) =>
            {
                el.addEventListener('click', (e) =>
                {
                    e.preventDefault();
                    e.stopPropagation();
                    const action = el.getAttribute('data-dcr-action');
                    if (action === 'toggle-pause') r.togglePause();
                    else if (action === 'stop') r.stopReplays();
                    else if (action === 'toggle-sync') s.setSyncEnabled(!s.syncEnabled);
                    else if (action === 'toggle-mpv')
                    {
                        if (s.mpvEnrolled) s.setMpvSync(false, false);
                        else s.setMpvSync(true, true);
                    }
                });
            });

            this.popoverEl.querySelectorAll('[data-dcr-speed]').forEach((el) =>
            {
                el.addEventListener('click', (e) =>
                {
                    e.preventDefault();
                    e.stopPropagation();
                    r.setSpeed(Number(el.getAttribute('data-dcr-speed')));
                });
            });

            this._positionPopover(this.pauseBtnEl);
        }

        _isMessageContextMenu(menu)
        {
            if (!menu || menu.getAttribute('role') !== 'menu') return false;
            const id = (menu.id || '').toLowerCase();
            if (id === 'message' || id === 'message-actions') return true;
            if (id === 'user-context' || id === 'channel-context' || id === 'guild-context' || id === 'textarea-context')
            {
                return false;
            }
            if (menu.querySelector('[id^="message-copy-link"], [id^="message-mark-unread"], [id^="message-reply"], [id^="message-actions-"]'))
            {
                return true;
            }
            if (this.lastContextMessage && (Date.now() - this.lastContextMessage.timestamp) < 1500)
            {
                const items = Array.from(menu.querySelectorAll('[role="menuitem"]'));
                const texts = items.map((el) => (el.textContent || '').trim().toLowerCase());
                if (texts.some((t) => t === 'copy message link' || t === 'mark unread'))
                {
                    return true;
                }
            }
            return false;
        }

        _maybeEnhanceContextMenu(menu)
        {
            if (!this._isMessageContextMenu(menu)) return;
            if (menu.querySelector('[data-dcr-menu-group="true"]')) return;
            if (!this.lastContextMessage || (Date.now() - this.lastContextMessage.timestamp) > 1500)
            {
                return;
            }

            const msgElement = (this.lastContextMessage.element && this.lastContextMessage.element.isConnected)
                ? this.lastContextMessage.element
                : findMessageInChatList(this.lastContextMessage.id);

            if (!isMessageLi(msgElement)) return;

            const groups = menu.querySelectorAll('[role="group"]');
            const container = (groups.length > 0 && groups[0].parentElement)
                ? groups[0].parentElement
                : (menu.querySelector('[class*="scroller"]') || menu);

            const inThread = isInsideSplitThread(msgElement);

            const group = document.createElement('div');
            group.setAttribute('role', 'group');
            group.setAttribute('data-dcr-menu-group', 'true');

            const separator = document.createElement('div');
            separator.setAttribute('role', 'separator');
            separator.className = 'dcr-menu-separator';

            const item = document.createElement('div');
            item.id = 'message-dcr-queue-start';
            item.setAttribute('role', 'menuitem');
            item.setAttribute('tabindex', '-1');
            item.className = 'dcr-menu-item';
            item.title = 'Click: Queue start point (starts when YouTube/Twitch plays) • Shift+Click: Start playing immediately';

            const label = document.createElement('div');
            label.className = 'dcr-menu-item-label';
            label.textContent = inThread ? 'Queue Start (Thread)' : 'Queue Start';

            const icon = document.createElement('div');
            icon.className = 'dcr-menu-item-icon';
            icon.innerHTML = ICON_QUEUE_START;

            item.appendChild(label);
            item.appendChild(icon);

            const activate = (e) =>
            {
                e.preventDefault();
                e.stopPropagation();
                const startImmediately = Boolean(e.shiftKey);
                this._closeDiscordMenu(menu);
                const targetEl = msgElement.isConnected ? msgElement : findMessageInChatList(msgElement.id);
                if (isMessageLi(targetEl))
                {
                    if (startImmediately)
                    {
                        this.replayer.playFromElement(targetEl, { queueOnly: false });
                    }
                    else
                    {
                        this.replayer.queueStartFromElement(targetEl);
                    }
                }
            };

            item.addEventListener('click', activate);
            item.addEventListener('keydown', (e) =>
            {
                if (e.key === 'Enter' || e.key === ' ')
                {
                    activate(e);
                }
            });

            group.appendChild(separator);
            group.appendChild(item);

            container.appendChild(group);
        }

        _closeDiscordMenu(menu)
        {
            const target = (menu && menu.isConnected) ? menu : document;
            target.dispatchEvent(new KeyboardEvent('keydown', {
                key: 'Escape',
                code: 'Escape',
                keyCode: 27,
                which: 27,
                bubbles: true,
                cancelable: true,
            }));
        }
    }
    //#endregion

    //#region Tagged Loggers
    function _log(logger = console.log, ...args)
    {
        logger("[ChatReplay]", ...args);
    }
    function log(...args) { _log(console.log, ...args); }
    function info(...args) { _log(console.info, ...args); }
    function warn(...args) { _log(console.warn, ...args); }
    function error(...args) { _log(console.error, ...args); }
    //#endregion

    //#region Global General Utils
    function getElementByXpath(path)
    {
        return document.evaluate(path, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
    }
    pageWindow['getElementByXpath'] = getElementByXpath;

    async function sleepAsync(timeMS)
    {
        return new Promise((resolve) => setTimeout(resolve, timeMS));
    }
    pageWindow['sleepAsync'] = sleepAsync;
    //#endregion

    //#region Global Variable Replay Controller & UI
    const controller = new ChatReplayer();
    const ui = new DiscordReplayUI(controller);
    pageWindow['chatReplay'] = controller;
    pageWindow['chatReplayUI'] = ui;
    //#endregion
})();
