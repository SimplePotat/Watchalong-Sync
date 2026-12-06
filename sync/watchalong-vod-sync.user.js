// ==UserScript==
// @name         Watchalong VOD Sync (Twitch & YouTube)
// @namespace    http://tampermonkey.net/
// @version      0.2.0
// @description  Syncs play/pause on Twitch VODs and YouTube videos/VODs with Discord Chat Replay (Queue Start) and MPV via the local Watchalong Sync hub.
// @author       Watchalong Sync
// @match        https://www.twitch.tv/*
// @match        https://m.twitch.tv/*
// @match        https://www.youtube.com/*
// @match        https://m.youtube.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=twitch.tv
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @noframes
// ==/UserScript==

(function ()
{
    'use strict';

    const SYNC_HOST = '127.0.0.1';
    const SYNC_PORT = 47821;
    const SYNC_HTTP_BASE = `http://${SYNC_HOST}:${SYNC_PORT}`;
    const ECHO_SUPPRESS_MS = 750;

    const IS_TWITCH = location.hostname.endsWith('twitch.tv');
    const IS_YOUTUBE = location.hostname.endsWith('youtube.com');
    const IS_MOBILE_YT = location.hostname === 'm.youtube.com';
    const CLIENT_KIND = IS_YOUTUBE ? 'youtube' : (IS_TWITCH ? 'twitch' : 'unknown');

    if (CLIENT_KIND === 'unknown') return;

    function log(...args) { console.log(`[WatchalongSync:${CLIENT_KIND}]`, ...args); }

    //#region Trusted-Types-safe DOM & SVG helpers (no HTML string sinks for YouTube CSP)
    const SVG_NS = 'http://www.w3.org/2000/svg';

    function createSvgNode(tag, attrs = {}, children = [])
    {
        const el = document.createElementNS(SVG_NS, tag);
        for (const [k, v] of Object.entries(attrs))
        {
            el.setAttribute(k, String(v));
        }
        for (const child of children)
        {
            el.appendChild(child);
        }
        return el;
    }

    function buildSyncIconSvg()
    {
        return createSvgNode('svg', {
            width: '20',
            height: '20',
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '2.1',
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
            'aria-hidden': 'true',
        }, [
            createSvgNode('path', { d: 'M17 2l4 4-4 4' }),
            createSvgNode('path', { d: 'M3 11v-1a4 4 0 0 1 4-4h14' }),
            createSvgNode('path', { d: 'M7 22l-4-4 4-4' }),
            createSvgNode('path', { d: 'M21 13v1a4 4 0 0 1-4 4H3' }),
        ]);
    }

    function injectStyles()
    {
        if (document.getElementById('wsync-vod-styles')) return;
        const style = document.createElement('style');
        style.id = 'wsync-vod-styles';
        style.textContent = `
            .wsync-ctrl-btn {
                position: relative;
                display: inline-flex !important;
                align-items: center;
                justify-content: center;
                border: none;
                background: transparent;
                color: #ffffff;
                cursor: pointer;
                padding: 0;
                opacity: 0.9;
                transition: opacity 0.15s ease, transform 0.08s ease;
            }
            .wsync-ctrl-btn:hover {
                opacity: 1;
            }
            .wsync-ctrl-btn:active {
                transform: scale(0.94);
            }
            .wsync-ctrl-btn.wsync-twitch-btn {
                width: 30px;
                height: 30px;
                border-radius: 4px;
                margin-right: 4px;
            }
            .wsync-ctrl-btn.wsync-twitch-btn:hover {
                background: rgba(255, 255, 255, 0.14);
            }
            .wsync-ctrl-btn.wsync-yt-btn {
                width: 48px;
                height: 100%;
                vertical-align: top;
            }
            .wsync-ctrl-btn.wsync-m-yt-btn {
                width: 36px;
                height: 36px;
                border-radius: 50%;
            }
            .wsync-ctrl-btn.wsync-offline,
            .wsync-ctrl-btn.wsync-tab-muted {
                opacity: 0.45;
            }
            .wsync-dot {
                position: absolute;
                right: 4px;
                bottom: 5px;
                width: 7px;
                height: 7px;
                border-radius: 50%;
                border: 1.5px solid rgba(15, 15, 18, 0.9);
                display: none;
                pointer-events: none;
            }
            .wsync-yt-btn .wsync-dot {
                right: 10px;
                bottom: 10px;
            }
            .wsync-dot.wsync-on {
                display: block;
                background: #23a55a;
            }
            .wsync-dot.wsync-off {
                display: block;
                background: #949ba4;
            }
            .wsync-dot.wsync-muted {
                display: block;
                background: #f0b232;
            }
            .wsync-toast {
                position: fixed;
                bottom: 72px;
                right: 24px;
                z-index: 2147483640;
                padding: 8px 13px;
                border-radius: 8px;
                background: rgba(17, 18, 20, 0.92);
                border: 1px solid rgba(255, 255, 255, 0.14);
                color: #f2f3f5;
                font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
                font-size: 13px;
                font-weight: 500;
                box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45);
                pointer-events: none;
                opacity: 0;
                transition: opacity 0.15s ease;
            }
            .wsync-toast.wsync-toast-visible {
                opacity: 1;
            }
        `;
        (document.head || document.documentElement).appendChild(style);
    }

    let toastTimer = null;
    function showToast(msg, durationMs = 1800)
    {
        injectStyles();
        const host = document.fullscreenElement || document.body;
        if (!host) return;
        let el = document.getElementById('wsync-toast');
        if (!el)
        {
            el = document.createElement('div');
            el.id = 'wsync-toast';
            el.className = 'wsync-toast';
        }
        if (el.parentNode !== host)
        {
            host.appendChild(el);
        }
        el.textContent = msg;
        el.classList.add('wsync-toast-visible');
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.classList.remove('wsync-toast-visible'), durationMs);
    }
    //#endregion

    //#region Hub Sync Client (WebSocket + GM_xmlhttpRequest fallback)
    class VodSyncClient
    {
        constructor(onRemotePause)
        {
            this.onRemotePause = onRemotePause;
            this.clientId = `${CLIENT_KIND}-${Math.random().toString(36).slice(2, 10)}`;
            this.hubId = null;
            this.active = false;
            this.sessionGen = 0;

            this.connected = false;
            this.transport = 'none';
            this.syncEnabled = true;
            this.mpvConnected = false;
            this.mpvEnrolled = false;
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

        _resetDisconnectState()
        {
            this.connected = false;
            this.transport = 'none';
            this.mpvConnected = false;
            this.mpvEnrolled = false;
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

        start()
        {
            if (this.active) return;
            this.active = true;
            this.sessionGen += 1;
            this.wsFailures = 0;
            this.reconnectAttempts = 0;
            this._connect(this.sessionGen);
        }

        stop()
        {
            if (!this.active && !this.ws && !this.pollingActive) return;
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

        _connect(gen)
        {
            if (!this.active || gen !== this.sessionGen || this.pollingActive) return;
            if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING))
            {
                return;
            }

            try
            {
                const url = `ws://${SYNC_HOST}:${SYNC_PORT}/ws?client=${CLIENT_KIND}&id=${encodeURIComponent(this.clientId)}`;
                const ws = new WebSocket(url);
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
                    log('Connected to Watchalong Sync hub via WebSocket');
                    this._sendWs({ type: 'hello', client: CLIENT_KIND, clientId: this.clientId });
                    this._startPing();
                    this.emitChange();
                };

                ws.onmessage = (event) =>
                {
                    if (!this.active || gen !== this.sessionGen || this.ws !== ws) return;
                    try { this._handleHubMessage(JSON.parse(event.data)); }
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
                    this._connect(gen);
                }
            }, delayMs);
        }

        _startPing()
        {
            this._stopPing();
            this.pingTimer = setInterval(() => this._sendWs({ type: 'ping' }), 20000);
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
                try { this.ws.send(JSON.stringify(payload)); return true; }
                catch { return false; }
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
                this.clients = state.clients || this.clients;
                log('Connected to Watchalong Sync hub via HTTP long-poll fallback');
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
                        const q = `/events?client=${CLIENT_KIND}&id=${encodeURIComponent(this.clientId)}&since=${this.lastSeq}&actionSince=${this.lastActionSeq}${hubParam}&timeout=25`;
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
                    this.onRemotePause(msg.paused, msg.origin || 'sync');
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
                    origin: CLIENT_KIND,
                });
            }
            else if (this.transport === 'http')
            {
                this._gmRequest('POST', '/state', {
                    paused: Boolean(paused),
                    origin: CLIENT_KIND,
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
                    origin: CLIENT_KIND,
                });
            }
            else if (this.transport === 'http')
            {
                this._gmRequest('POST', '/sync', {
                    syncEnabled: next,
                    origin: CLIENT_KIND,
                }).then((snap) =>
                {
                    if (snap && this._applyMetaSnapshot(snap))
                    {
                        this.emitChange();
                    }
                }).catch(() => { /* ignore */ });
            }
        }
    }
    //#endregion

    //#region Video Player Adapter (Twitch VOD + YouTube Video/VOD)
    class VodPlayerSyncController
    {
        constructor()
        {
            this.currentUrl = location.href;
            this.isVodPage = false;
            this.tabMuted = false;
            this.video = null;
            this.controlBtn = null;
            this.controlDot = null;

            this.suppressUntil = 0;
            this.expectedPaused = null;
            this.remoteOpId = 0;
            this.awaitingInitialAutoplay = false;
            this.navigatingUntil = 0;
            this.lastUserInputAt = 0;
            this.isScrubbing = false;
            this.scrubReleaseUntil = 0;
            this.wasAdShowing = false;
            this.pendingRemoteAction = null;

            this._boundOnPlay = () => this._onLocalVideoEvent(false);
            this._boundOnPause = () => this._onLocalVideoEvent(true);
            this._boundOnLoadStart = () =>
            {
                this.awaitingInitialAutoplay = true;
                this.lastUserInputAt = 0;
            };

            this.sync = new VodSyncClient((paused, origin) => this._applyRemotePause(paused, origin));
            this.sync.onChange(() => this._updateControlButton());

            injectStyles();
            this._setupUserInputTracking();
            this._setupNavigationAndDomWatchers();
            this._onRouteCheck(true);
        }

        _isSupportedVideoPage()
        {
            if (IS_TWITCH)
            {
                return /^(?:\/videos\/\d+|\/[^/]+\/video\/\d+|\/collections\/[^/]+)(?:\/|$)/.test(location.pathname);
            }
            if (IS_YOUTUBE)
            {
                return location.pathname === '/watch' || location.pathname.startsWith('/live/');
            }
            return false;
        }

        _getPlayerRoot()
        {
            if (IS_YOUTUBE)
            {
                return document.getElementById('movie_player') || (this.video ? this.video.closest('.html5-video-player') : null);
            }
            if (IS_TWITCH && this.video)
            {
                return this.video.closest('[data-a-target="video-player"], .video-player');
            }
            return null;
        }

        _isAdShowing()
        {
            if (IS_YOUTUBE)
            {
                const player = document.getElementById('movie_player');
                return Boolean(
                    player && (
                        player.classList.contains('ad-showing') ||
                        player.classList.contains('ad-interrupting')
                    )
                );
            }
            if (IS_TWITCH)
            {
                const root = this._getPlayerRoot();
                if (!root) return false;
                return Boolean(root.querySelector('[data-a-target="video-ad-label"], [data-a-target="video-ad-countdown"]'));
            }
            return false;
        }

        _findMainVideo()
        {
            if (IS_YOUTUBE)
            {
                // Strictly scope to #movie_player (never inline previews, miniplayer, or Shorts)
                return document.querySelector('#movie_player video.html5-main-video');
            }
            if (IS_TWITCH)
            {
                const allVideos = Array.from(document.querySelectorAll('[data-a-target="video-player"] video, .video-player__container video, .video-player video'));
                let best = null;
                let bestArea = 0;
                for (const v of allVideos)
                {
                    if (v.closest('[class*="mini-player"]')) continue;
                    const rect = v.getBoundingClientRect();
                    if (rect.width < 200 || rect.height < 120) continue;
                    const area = rect.width * rect.height;
                    if (area > bestArea)
                    {
                        bestArea = area;
                        best = v;
                    }
                }
                return best;
            }
            return null;
        }

        _isEditableTarget(target)
        {
            if (!(target instanceof Element)) return false;
            const tag = target.tagName;
            return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target.isContentEditable) || Boolean(target.closest('[contenteditable="true"]'));
        }

        _isScrubBarTarget(target)
        {
            if (!(target instanceof Element)) return false;
            return Boolean(target.closest(
                '.ytp-progress-bar, .ytp-scrubber-container, [data-a-target="player-seekbar"], [role="slider"]'
            ));
        }

        _setupUserInputTracking()
        {
            window.addEventListener('pointerdown', (e) =>
            {
                const target = e.target;
                if (!(target instanceof Element)) return;
                if (target.closest('#wsync-vod-ctrl-btn')) return;

                if (this._isScrubBarTarget(target))
                {
                    this.isScrubbing = true;
                    return;
                }

                const root = this._getPlayerRoot();
                if (root && root.contains(target))
                {
                    this.lastUserInputAt = Date.now();
                }
            }, true);

            const endScrub = () =>
            {
                if (this.isScrubbing)
                {
                    this.isScrubbing = false;
                    this.scrubReleaseUntil = performance.now() + 180;
                }
            };
            window.addEventListener('pointerup', endScrub, true);
            window.addEventListener('pointercancel', endScrub, true);

            window.addEventListener('keydown', (e) =>
            {
                if (this._isEditableTarget(e.target) || this._isEditableTarget(document.activeElement)) return;
                if (e.code === 'Space' || e.key === ' ' || e.key === 'k' || e.key === 'K' || e.key === 'MediaPlayPause')
                {
                    this.lastUserInputAt = Date.now();
                }
            }, true);
        }

        _setupNavigationAndDomWatchers()
        {
            window.addEventListener('yt-navigate-start', () =>
            {
                this.navigatingUntil = performance.now() + 1200;
                this.awaitingInitialAutoplay = true;
                this.lastUserInputAt = 0;
            });
            window.addEventListener('yt-navigate-finish', () => this._onRouteCheck(true));
            window.addEventListener('popstate', () => this._onRouteCheck(true));

            setInterval(() =>
            {
                if (location.href !== this.currentUrl)
                {
                    this._onRouteCheck(true);
                }
                else if (this.isVodPage)
                {
                    this._ensureVideoHooked();
                    this._ensureControlButton();
                    this._checkAdTransition();
                }
            }, 600);
        }

        _checkAdTransition()
        {
            const adNow = this._isAdShowing();
            if (this.wasAdShowing && !adNow)
            {
                // Ad just finished: guard auto-resume of main content and apply any pending remote command
                this.awaitingInitialAutoplay = true;
                this.lastUserInputAt = 0;
                if (this.pendingRemoteAction)
                {
                    const pending = this.pendingRemoteAction;
                    this.pendingRemoteAction = null;
                    this._applyRemotePause(pending.paused, pending.origin);
                }
            }
            this.wasAdShowing = adNow;
        }

        _onRouteCheck(urlChanged)
        {
            this.currentUrl = location.href;
            const supported = this._isSupportedVideoPage();
            if (!supported)
            {
                if (this.isVodPage)
                {
                    this.isVodPage = false;
                    this.pendingRemoteAction = null;
                    this._detachVideo();
                    this._removeControlButton();
                    this.sync.stop();
                    log('Left video/VOD page — sync disconnected');
                }
                return;
            }

            if (!this.isVodPage || urlChanged)
            {
                this.isVodPage = true;
                this.awaitingInitialAutoplay = true;
                this.lastUserInputAt = 0;
                this.pendingRemoteAction = null;
                this.suppressUntil = 0;
                this.expectedPaused = null;
                if (!this.tabMuted)
                {
                    this.sync.start();
                }
                this._ensureVideoHooked();
                this._ensureControlButton();
            }
        }

        _ensureVideoHooked()
        {
            const found = this._findMainVideo();
            if (found === this.video) return;

            this._detachVideo();
            if (!found) return;

            this.video = found;
            this.awaitingInitialAutoplay = true;
            this.lastUserInputAt = 0;
            this.video.addEventListener('play', this._boundOnPlay);
            this.video.addEventListener('pause', this._boundOnPause);
            this.video.addEventListener('loadstart', this._boundOnLoadStart);
            log('Hooked main video element');
        }

        _detachVideo()
        {
            if (this.video)
            {
                this.video.removeEventListener('play', this._boundOnPlay);
                this.video.removeEventListener('pause', this._boundOnPause);
                this.video.removeEventListener('loadstart', this._boundOnLoadStart);
                this.video = null;
            }
        }

        _onLocalVideoEvent(isPaused)
        {
            if (this.tabMuted) return;
            if (!this.video || !this.video.isConnected || !this._isSupportedVideoPage()) return;

            // Synchronous route change check blocks SPA teardown pauses
            if (location.href !== this.currentUrl)
            {
                this._onRouteCheck(true);
                return;
            }

            const now = performance.now();
            if (now < this.navigatingUntil) return;
            if (this._isAdShowing())
            {
                this.wasAdShowing = true;
                return;
            }
            if (this.isScrubbing || now < this.scrubReleaseUntil) return;

            // Echo suppression: consume immediately on first matching echo so rapid double-taps pass
            if (now < this.suppressUntil && isPaused === this.expectedPaused)
            {
                this.suppressUntil = 0;
                this.expectedPaused = null;
                return;
            }

            // Clear any older suppression and supersede pending remote play promises
            this.suppressUntil = 0;
            this.expectedPaused = null;
            this.remoteOpId += 1;

            if (isPaused)
            {
                // Once the user pauses, the next Play is always intentional
                this.awaitingInitialAutoplay = false;
            }
            else if (this.awaitingInitialAutoplay)
            {
                this.awaitingInitialAutoplay = false;
                if ((Date.now() - this.lastUserInputAt) > 1000)
                {
                    log('Ignored automatic initial/post-ad autoplay');
                    return;
                }
            }

            this.sync.sendPaused(isPaused);
        }

        _applyRemotePause(paused, origin)
        {
            if (this.tabMuted) return;
            this._ensureVideoHooked();
            if (!this.video || !this.video.isConnected || !this.isVodPage) return;

            const targetPaused = Boolean(paused);
            if (this._isAdShowing())
            {
                this.wasAdShowing = true;
                this.pendingRemoteAction = { paused: targetPaused, origin };
                return;
            }

            if (this.video.paused === targetPaused)
            {
                return;
            }

            const opId = ++this.remoteOpId;
            this.awaitingInitialAutoplay = false;
            this.expectedPaused = targetPaused;
            this.suppressUntil = performance.now() + ECHO_SUPPRESS_MS;

            if (targetPaused)
            {
                this.video.pause();
                showToast(`Paused (from ${origin})`);
            }
            else
            {
                const playPromise = this.video.play();
                if (playPromise && typeof playPromise.then === 'function')
                {
                    playPromise.then(() =>
                    {
                        if (opId === this.remoteOpId)
                        {
                            showToast(`Playing (from ${origin})`);
                        }
                    }).catch((err) =>
                    {
                        if (opId !== this.remoteOpId) return;
                        if (err && err.name === 'NotAllowedError' && this.video && this.video.paused)
                        {
                            this.suppressUntil = 0;
                            this.expectedPaused = null;
                            showToast(`Play blocked by browser — click video (from ${origin})`, 2600);
                        }
                    });
                }
                else
                {
                    showToast(`Playing (from ${origin})`);
                }
            }
        }

        _findControlBarContainer()
        {
            if (IS_YOUTUBE)
            {
                if (IS_MOBILE_YT)
                {
                    return (
                        document.querySelector('.player-controls-top') ||
                        document.querySelector('.player-controls-bottom') ||
                        document.querySelector('#movie_player .ytp-right-controls')
                    );
                }
                return document.querySelector('#movie_player .ytp-right-controls');
            }
            if (IS_TWITCH)
            {
                const root = this._getPlayerRoot();
                if (root)
                {
                    return root.querySelector('.player-controls__right-control-group');
                }
            }
            return null;
        }

        _toggleTabMute()
        {
            this.tabMuted = !this.tabMuted;
            if (this.tabMuted)
            {
                this.sync.stop();
                showToast('Watchalong Sync: Detach this tab (Shift+Click to rejoin)', 2200);
            }
            else
            {
                this.sync.start();
                showToast('Watchalong Sync: Rejoined this tab');
            }
            this._updateControlButton();
        }

        _ensureControlButton()
        {
            const bar = this._findControlBarContainer();
            if (!bar) return;

            const existing = document.getElementById('wsync-vod-ctrl-btn');
            if (existing && bar.contains(existing))
            {
                this.controlBtn = existing;
                return;
            }
            if (existing) existing.remove();

            const btn = document.createElement('button');
            btn.id = 'wsync-vod-ctrl-btn';
            btn.type = 'button';
            btn.className = IS_YOUTUBE
                ? (IS_MOBILE_YT ? 'wsync-ctrl-btn wsync-m-yt-btn' : 'ytp-button wsync-ctrl-btn wsync-yt-btn')
                : 'wsync-ctrl-btn wsync-twitch-btn';
            btn.setAttribute('aria-label', 'Toggle Watchalong Pause Sync');

            const dot = document.createElement('span');
            dot.className = 'wsync-dot';

            btn.appendChild(buildSyncIconSvg());
            btn.appendChild(dot);

            // Prevent button focus retention so Spacebar still pauses/plays the video
            btn.addEventListener('mousedown', (e) => e.preventDefault());

            btn.addEventListener('click', (e) =>
            {
                e.preventDefault();
                e.stopPropagation();
                btn.blur();

                if (e.shiftKey)
                {
                    this._toggleTabMute();
                    return;
                }
                if (this.tabMuted)
                {
                    this._toggleTabMute();
                    return;
                }
                if (!this.sync.connected)
                {
                    showToast('Watchalong Sync hub offline (run watchalong_sync.py)', 2400);
                    return;
                }
                const next = !this.sync.syncEnabled;
                this.sync.setSyncEnabled(next);
                showToast(`Watchalong Sync: ${next ? 'ON' : 'OFF'}`);
            });

            btn.addEventListener('contextmenu', (e) =>
            {
                e.preventDefault();
                e.stopPropagation();
                btn.blur();
                this._toggleTabMute();
            });

            bar.insertBefore(btn, bar.firstChild);
            this.controlBtn = btn;
            this.controlDot = dot;
            this._updateControlButton();
        }

        _removeControlButton()
        {
            const existing = document.getElementById('wsync-vod-ctrl-btn');
            if (existing) existing.remove();
            this.controlBtn = null;
            this.controlDot = null;
        }

        _updateControlButton()
        {
            if (!this.controlBtn || !this.controlBtn.isConnected || !this.controlDot) return;
            const s = this.sync;
            this.controlBtn.classList.toggle('wsync-tab-muted', this.tabMuted);
            this.controlBtn.classList.toggle('wsync-offline', !this.tabMuted && !s.connected);
            this.controlDot.className = 'wsync-dot';

            if (this.tabMuted)
            {
                this.controlDot.classList.add('wsync-muted');
                this.controlBtn.title = 'Watchalong Sync: Detached (this tab only)\nClick or Shift+Click to rejoin';
            }
            else if (s.connected)
            {
                this.controlDot.classList.add(s.syncEnabled ? 'wsync-on' : 'wsync-off');
                const mpvStatus = !s.mpvConnected ? '–' : (s.mpvEnrolled ? '✓' : 'standby');
                this.controlBtn.title = `Watchalong Sync: ${s.syncEnabled ? 'ON' : 'OFF'}\nDiscord: ${s.clients.discord ? '✓' : '–'} • MPV: ${mpvStatus}\nClick: Toggle Global Sync • Shift+Click / Right-click: Detach this tab`;
            }
            else
            {
                this.controlBtn.title = 'Watchalong Sync: Hub offline (start watchalong_sync.py)\nShift+Click: Detach this tab';
            }
        }
    }
    //#endregion

    new VodPlayerSyncController();
})();
