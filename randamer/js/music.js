/**
 * 易点名 · 背景音乐（等待曲 + 抽中曲双轨）
 *
 * 两个角色，各一个播放器，曲目由 music/playlist.json 的 tracks.idle / tracks.draw 指定：
 *   - idle（ticktock）：等待时播放。可配 trimStart / trimEnd（秒），即「掐掉开头 N 秒、
 *     掐掉结尾 M 秒」，在剩余区间里循环。0 = 不掐。
 *   - draw（victory）：抽选进行中播放，每次开始都从头，**不记进度**；播不完就循环，
 *     避免长抽选中途变哑。
 *
 * 切换语义：
 *   开抽 → idle.pause()（浏览器原生暂停，位置保留）→ draw.currentTime = 0 起播
 *   收抽 → draw.pause()（位置不保留，下次反正归零）→ idle.play() 从暂停处**续播**
 *
 * 音量：只有胶囊里的那一个滑杆（masterVolume），两首共用，全程不做任何自动调整。
 * 两首的响度均衡在**文件层面**完成（Victory 整轨 -7.11 dB，对齐到 Tick-Tock 的
 * -13.13 LUFS），所以同一个滑杆位置切换不会出现音量跳变。
 *
 * 曲目首次使用才下载，球内水位线 = 两首合计已下载字节 / 合计总字节；下载完成后写进
 * Cache Storage（`randamer-music-v2`），之后零网络。
 */
(function () {
    'use strict';

    var PLAYLIST_URL = new URL('music/playlist.json', document.baseURI).href;
    var CACHE_NAME = 'randamer-music-v2';
    var LEGACY_CACHE = 'randamer-music-v1';
    var VOLUME_KEY = 'randamer.musicVolume';
    var ROLES = ['idle', 'draw'];

    // playlist.json 缺 defaultVolume 时的兜底
    var FALLBACK_VOLUME = 0.7;

    // 等待曲的循环判定间隔：80ms 足够准，且不怕缓冲造成的定时漂移
    var TRIM_TICK = 80;

    var els = null;
    var state = 'off';        // 'off' | 'loading' | 'on'
    var busy = false;         // 防止连点触发两次加载

    var playlistReady = false;

    // 角色 → 播放器。url/title/size/trim* 由 playlist.json 填充
    var TRACKS = {
        idle: { role: 'idle', el: null, objUrl: '', url: '', title: '', size: 0, trimStart: 0, trimEnd: 0, watcher: 0 },
        draw: { role: 'draw', el: null, objUrl: '', url: '', title: '', size: 0, trimStart: 0, trimEnd: 0, watcher: 0 }
    };

    var masterVolume = FALLBACK_VOLUME;
    var hasStoredVolume = false;
    var abortCtrl = null;

    // ---------- 小工具 ----------

    function num(value, fallback, min, max) {
        var n = Number(value);
        if (!isFinite(n)) { n = fallback; }
        return Math.min(max, Math.max(min, n));
    }

    // 页面设置里有「本地保存」开关，关掉时不要偷偷写 localStorage
    function storageOK() {
        return !(typeof localStorageEnabled !== 'undefined' && localStorageEnabled === false);
    }

    // 抽选是否正在进行（shifouzaiyunxing 是 script.js 的顶层变量）
    function isDrawing() {
        return typeof shifouzaiyunxing !== 'undefined' && shifouzaiyunxing === true;
    }

    function showHint(message) {
        if (typeof showCustomAlert === 'function') {
            showCustomAlert(message, '背景音乐');
        } else {
            console.warn('[music]', message);
        }
    }

    // ---------- 音量（只有一个滑杆，无自动调整） ----------

    function applyVolume() {
        for (var i = 0; i < ROLES.length; i++) {
            var el = TRACKS[ROLES[i]].el;
            if (el) { el.volume = masterVolume; }
        }
    }

    function paintRange() {
        if (!els || !els.range) { return; }
        var pct = Math.round(masterVolume * 100);
        els.range.value = String(pct);
        els.range.style.background =
            'linear-gradient(to right, #23242a 0%, #23242a ' + pct + '%,' +
            ' rgba(35, 36, 42, 0.28) ' + pct + '%, rgba(35, 36, 42, 0.28) 100%)';
    }

    function onRangeInput() {
        masterVolume = Math.min(100, Math.max(0, Number(els.range.value))) / 100;
        paintRange();
        applyVolume();
    }

    function readStoredVolume() {
        try {
            if (!storageOK()) { return null; }
            var raw = localStorage.getItem(VOLUME_KEY);
            if (raw === null) { return null; }
            var n = Number(raw);
            return isFinite(n) ? Math.min(1, Math.max(0, n)) : null;
        } catch (err) {
            return null;
        }
    }

    function persistVolume() {
        try {
            if (!storageOK()) { return; }
            localStorage.setItem(VOLUME_KEY, String(masterVolume));
        } catch (err) {
            // 隐私模式 / 配额满：只是记不住音量，不影响播放
        }
    }

    // ---------- 下载与缓存 ----------

    function cacheAvailable() {
        return !!(window.caches && window.isSecureContext);
    }

    async function matchCache(url) {
        if (!cacheAvailable()) { return null; }
        try {
            var cache = await caches.open(CACHE_NAME);
            var hit = await cache.match(url);
            return hit ? await hit.blob() : null;
        } catch (err) {
            console.warn('[music] 读取缓存失败', err);
            return null;
        }
    }

    async function storeCache(url, blob) {
        if (!cacheAvailable()) { return false; }
        try {
            var cache = await caches.open(CACHE_NAME);
            await cache.put(url, new Response(blob, {
                headers: {
                    'Content-Type': blob.type || 'audio/mpeg',
                    'Content-Length': String(blob.size)
                }
            }));
            return true;
        } catch (err) {
            // 配额不足 / 隐私模式：文件本次仍在内存里，播放不受影响
            console.warn('[music] 写入缓存失败（不影响本次播放）', err);
            return false;
        }
    }

    // 上一版留下的单曲缓存（Star Sky）不再使用，顺手清掉，别白占空间
    function dropLegacyCache() {
        if (!cacheAvailable()) { return; }
        try { caches.delete(LEGACY_CACHE); } catch (err) { /* 忽略 */ }
    }

    async function downloadTrack(url, track, onProgress) {
        var report = typeof onProgress === 'function' ? onProgress : function () {};
        abortCtrl = (typeof AbortController === 'function') ? new AbortController() : null;
        var init = { cache: 'force-cache' };
        if (abortCtrl) { init.signal = abortCtrl.signal; }

        var resp = await fetch(url, init);
        if (!resp.ok) {
            throw new Error('下载 ' + track.title + ' 失败（HTTP ' + resp.status + '）');
        }

        var total = Number(resp.headers.get('content-length')) || Number(track.size) || 0;
        var type = resp.headers.get('content-type') || 'audio/mpeg';

        if (!resp.body || typeof resp.body.getReader !== 'function') {
            // 老浏览器拿不到流式 body：只能整体等，进度给个下限占位
            report(0.2);
            var whole = await resp.blob();
            report(1);
            return whole;
        }

        var reader = resp.body.getReader();
        var chunks = [];
        var received = 0;
        while (true) {
            var chunk = await reader.read();
            if (chunk.done) { break; }
            chunks.push(chunk.value);
            received += chunk.value.length;
            // 留 0.5% 给「写缓存 + 起播」，避免水位满格却还没出声
            report(total > 0 ? Math.min(0.995, received / total) : 0.6);
        }
        report(1);
        return new Blob(chunks, { type: type });
    }

    /** 两首一起取：缓存命中的直接取，剩下的一次性下载并按合计字节报总进度 */
    async function loadAllTracks() {
        var blobs = {};
        var missing = [];
        var totalBytes = 0;

        for (var i = 0; i < ROLES.length; i++) {
            var t = TRACKS[ROLES[i]];
            var hit = await matchCache(t.url);
            blobs[t.role] = hit;
            if (!hit) {
                missing.push(t);
                totalBytes += t.size || 0;
            }
        }
        if (!missing.length) { return blobs; }

        setState('loading');
        setProgress(0);

        var knownSizes = totalBytes > 0;
        var doneBytes = 0;
        for (var k = 0; k < missing.length; k++) {
            var track = missing[k];
            var base = doneBytes;
            var span = track.size || 0;
            var blob = await downloadTrack(track.url, track, function (p) {
                if (knownSizes) {
                    setProgress((base + p * span) / totalBytes);
                } else {
                    setProgress((k + p) / missing.length);
                }
            });
            doneBytes += blob.size || span;
            blobs[track.role] = blob;
            await storeCache(track.url, blob);
        }
        setProgress(1);
        return blobs;
    }

    function normalizeTrack(raw) {
        var cfg = raw || {};
        var file = (typeof cfg.file === 'string') ? cfg.file.trim() : '';
        return {
            file: file,
            title: (typeof cfg.title === 'string' && cfg.title) ? cfg.title : file,
            size: Number(cfg.size) || 0,
            trimStart: Math.max(0, Number(cfg.trimStart) || 0),
            trimEnd: Math.max(0, Number(cfg.trimEnd) || 0)
        };
    }

    function loadPlaylist() {
        if (playlistReady) { return Promise.resolve(true); }
        return fetch(PLAYLIST_URL, { cache: 'no-cache' })
            .then(function (resp) {
                if (!resp.ok) {
                    throw new Error('读取 music/playlist.json 失败（HTTP ' + resp.status + '）');
                }
                return resp.json();
            })
            .then(function (data) {
                var tracks = (data && data.tracks) || {};
                var idle = normalizeTrack(tracks.idle);
                var draw = normalizeTrack(tracks.draw);
                if (!idle.file || !draw.file) {
                    throw new Error('playlist.json 需要同时配置 tracks.idle（等待曲）与 tracks.draw（抽中曲）');
                }

                TRACKS.idle.url = new URL(idle.file, PLAYLIST_URL).href;
                TRACKS.idle.title = idle.title;
                TRACKS.idle.size = idle.size;
                // 掐头去尾只对等待曲生效
                TRACKS.idle.trimStart = idle.trimStart;
                TRACKS.idle.trimEnd = idle.trimEnd;

                TRACKS.draw.url = new URL(draw.file, PLAYLIST_URL).href;
                TRACKS.draw.title = draw.title;
                TRACKS.draw.size = draw.size;

                if (!hasStoredVolume) {
                    masterVolume = num(data && data.defaultVolume, FALLBACK_VOLUME, 0, 1);
                    paintRange();
                }

                playlistReady = true;
                return true;
            });
    }

    // ---------- 播放器 ----------

    function ensureElement(track) {
        if (!track.el) {
            track.el = new Audio();
            track.el.preload = 'auto';
            track.el.addEventListener('error', function () { onAudioError(track); });
            if (track.role === 'idle') {
                // 兜底：正常会被 trim 看门狗在到达结尾前拦下；万一漏了（曲子太短 /
                // 后台标签页定时器被节流），就在这里回到保留区间开头继续
                track.el.addEventListener('ended', function () {
                    if (state !== 'on') { return; }
                    try { track.el.currentTime = track.trimStart || 0; } catch (err) { /* 忽略 */ }
                    track.el.play().catch(function () { /* 忽略 */ });
                });
            }
        }
        return track.el;
    }

    function attachSource(track, blob) {
        var el = ensureElement(track);
        if (track.objUrl) { URL.revokeObjectURL(track.objUrl); }
        track.objUrl = URL.createObjectURL(blob);
        el.src = track.objUrl;
        // 抽中曲循环：抽选时长不确定，播完变哑很难看
        el.loop = (track.role === 'draw');
    }

    // ---- 等待曲：掐头去尾，在保留区间内循环 ----

    function idleEndTime() {
        var t = TRACKS.idle;
        var d = t.el ? t.el.duration : NaN;
        if (!isFinite(d) || d <= 0) { return 0; }
        var end = d - (t.trimEnd || 0);
        // 配置的掐头比曲子还长（单位填错之类）时视为不掐，别把播放卡死在结尾
        if (end <= t.trimStart + 1) { return 0; }
        return end;
    }

    function seekIdleStart() {
        var t = TRACKS.idle;
        if (!t.el) { return; }
        var start = t.trimStart || 0;
        if (start <= 0) { return; }
        var d = t.el.duration;
        // 起点比曲子还靠后：不跳，否则会直接落到结尾
        if (isFinite(d) && d > 0 && start >= d - 1) { return; }
        if (t.el.currentTime < start) {
            try { t.el.currentTime = start; } catch (err) { /* 元数据未就绪，等下次进来再补 */ }
        }
    }

    function startIdleWatcher() {
        var t = TRACKS.idle;
        stopIdleWatcher();
        if (!t.el) { return; }
        t.watcher = setInterval(function () {
            if (!t.el || t.el.paused) { return; }
            var end = idleEndTime();
            if (end > 0 && t.el.currentTime >= end) {
                t.el.currentTime = t.trimStart || 0;
            }
        }, TRIM_TICK);
    }

    function stopIdleWatcher() {
        var t = TRACKS.idle;
        if (t.watcher) {
            clearInterval(t.watcher);
            t.watcher = 0;
        }
    }

    async function playIdle() {
        var t = TRACKS.idle;
        if (!t.el) { return; }
        seekIdleStart();
        startIdleWatcher();
        try {
            await t.el.play();
        } catch (err) {
            onPlayRejected(err);
        }
    }

    function pauseIdle() {
        stopIdleWatcher();
        if (TRACKS.idle.el) { TRACKS.idle.el.pause(); }
    }

    // ---- 抽中曲：每次从头，不记进度 ----

    async function playDraw() {
        var t = TRACKS.draw;
        if (!t.el) { return; }
        try { t.el.currentTime = 0; } catch (err) { /* 元数据未就绪，忽略 */ }
        try {
            await t.el.play();
        } catch (err) {
            onPlayRejected(err);
        }
    }

    function pauseDraw() {
        if (TRACKS.draw.el) { TRACKS.draw.el.pause(); }
    }

    function onAudioError(track) {
        if (state === 'off') { return; }
        console.warn('[music] 音频出错', track && track.role,
            track && track.el && track.el.error);
        setState('off');
        stopIdleWatcher();
        pauseIdle();
        pauseDraw();
        showHint('音频播放失败，可能是文件损坏或格式不被支持。');
    }

    function onPlayRejected(err) {
        if (err && err.name === 'AbortError') { return; }
        console.warn('[music] 播放被拒绝', err);
        if (err && err.name === 'NotAllowedError') {
            setState('off');
            showHint('浏览器拦截了自动播放，请再点一次音乐图标。');
        }
    }

    // ---------- 状态与进度 ----------

    function setProgress(p) {
        if (!els || !els.water) { return; }
        els.water.style.height = (Math.min(1, Math.max(0, p)) * 100).toFixed(1) + '%';
    }

    function updateAria() {
        if (!els || !els.ball) { return; }
        els.ball.setAttribute('aria-pressed', state === 'on' ? 'true' : 'false');
        els.ball.setAttribute('aria-label',
            state === 'on' ? '关闭背景音乐'
                : (state === 'loading' ? '取消下载背景音乐' : '开启背景音乐'));
    }

    function setState(next) {
        state = next;
        if (!els || !els.container) { return; }
        els.container.classList.toggle('is-loading', next === 'loading');
        els.container.classList.toggle('is-on', next === 'on');
        updateAria();
    }

    function cancelLoad() {
        if (abortCtrl) {
            try { abortCtrl.abort(); } catch (err) { /* 忽略 */ }
        }
    }

    // ---------- 开关 ----------

    async function enable() {
        if (busy || state !== 'off') { return; }
        busy = true;
        stopIdleWatcher();
        try {
            await loadPlaylist();
            var blobs = await loadAllTracks();

            attachSource(TRACKS.idle, blobs.idle);
            attachSource(TRACKS.draw, blobs.draw);

            setState('on');
            applyVolume();

            // 正好在抽选中开启：直接放抽中曲，抽完再回到等待曲
            if (isDrawing()) {
                await playDraw();
            } else {
                await playIdle();
            }
        } catch (err) {
            setState('off');
            setProgress(0);
            if (err && err.name === 'AbortError') {
                // 用户主动取消下载，静默收尾
            } else {
                console.error('[music] 启动失败', err);
                showHint((err && err.message) ? err.message : '背景音乐加载失败');
            }
        } finally {
            busy = false;
            abortCtrl = null;
        }
    }

    function disable() {
        if (state !== 'on') { return; }
        setState('off');
        pauseIdle();
        pauseDraw();
    }

    function onBallClick() {
        if (state === 'on') { disable(); return; }
        if (state === 'loading') { cancelLoad(); return; }
        enable();
    }

    // ---------- 抽选切换（由 script.js 调用） ----------

    function onDrawStart() {
        if (state !== 'on') { return; }
        pauseIdle();                 // 位置保留，抽完接着放
        playDraw();                  // 每次从头
    }

    function onDrawEnd() {
        if (state !== 'on') { return; }
        pauseDraw();                 // 不记进度，下次 playDraw 会归零
        playIdle();                  // 从暂停处续播，不重播
    }

    // ---------- 初始化 ----------

    function init() {
        var container = document.getElementById('musicDockContainer');
        var ball = document.getElementById('musicBall');
        var water = document.getElementById('musicWater');
        var range = document.getElementById('musicVolume');
        if (!container || !ball || !water || !range) { return; }

        els = { container: container, ball: ball, water: water, range: range };

        var stored = readStoredVolume();
        if (stored !== null) {
            masterVolume = stored;
            hasStoredVolume = true;
        }
        paintRange();

        ball.addEventListener('click', function (e) {
            e.stopPropagation();
            onBallClick();
        });
        range.addEventListener('input', onRangeInput);
        range.addEventListener('change', persistVolume);
        range.addEventListener('click', function (e) { e.stopPropagation(); });

        updateAria();
        dropLegacyCache();
    }

    window.RandamerMusic = {
        onDrawStart: onDrawStart,
        onDrawEnd: onDrawEnd,
        isOn: function () { return state === 'on'; }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
