/**
 * 易点名 · 背景音乐（用户自行上传，等待曲 + 抽中曲双轨）
 *
 * 因版权原因，内置的两首示例音乐已替换为 0 字节占位文件，不再随应用分发。
 * playlist.json 仍保留这两首曲目的识别规则（文件名 / 标题 / 艺术家）与掐头去尾参数，
 * 用户上传同名音频时会自动匹配并应用剪辑。
 * 用户可在「设置 → 管理背景音乐」（或直接点击音乐球）打开管理弹窗，自行上传音频：
 *   - idle（等待音乐）：等待抽取时循环播放；
 *   - draw（抽选音乐）：抽选进行中播放，每次开始都从头，播不完就循环。
 *
 * 存储位置：
 *   - 桌面端（EasyClassDesktop）：上传到本地 Randamer 服务，保存在
 *     <EasyClassDesktop 数据目录>/data/randamer/music；
 *   - 网页端：保存在浏览器本地缓存（Cache Storage，`randamer-music-v3`）。
 *   旧版内置音乐缓存（v1 / v2）会在启动时清除。
 *
 * 切换语义：
 *   开抽 → idle.pause()（浏览器原生暂停，位置保留）→ draw.currentTime = 0 起播
 *   收抽 → draw.pause()（位置不保留，下次反正归零）→ idle.play() 从暂停处**续播**
 *
 * 音量：只有胶囊里的那一个滑杆（masterVolume），两首共用，全程不做任何自动调整。
 */
(function () {
    'use strict';

    var PLAYLIST_URL = new URL('music/playlist.json', document.baseURI).href;
    var CACHE_NAME = 'randamer-music-v3';
    var LEGACY_CACHES = ['randamer-music-v1', 'randamer-music-v2'];
    var VOLUME_KEY = 'randamer.musicVolume';
    var ROLES = ['idle', 'draw'];
    var ROLE_NAMES = { idle: '等待音乐', draw: '抽选音乐' };

    // playlist.json 缺 defaultVolume 时的兜底
    var FALLBACK_VOLUME = 0.7;

    // 等待曲的循环判定间隔：80ms 足够准，且不怕缓冲造成的定时漂移
    var TRIM_TICK = 80;

    // 上传限制与支持格式（与桌面端 randamer_app/server.py 保持一致）
    var MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
    var ALLOWED_AUDIO_EXT = /\.(mp3|wav|ogg|oga|m4a|aac|flac|opus|webm)$/i;

    var els = null;          // 音乐球 / 音量滑杆
    var dom = null;          // 管理弹窗
    var state = 'off';       // 'off' | 'loading' | 'on'
    var busy = false;        // 防止连点触发两次加载
    var loadSeq = 0;         // 取消加载用的序号

    var playlistReady = false;
    // playlist.json 里的曲目配置（含内置曲目的剪辑规则），用于识别用户上传的同名音频
    var playlistTracks = { idle: null, draw: null };

    // 角色 → 播放器
    var TRACKS = {
        idle: { role: 'idle', el: null, objUrl: '', trimStart: 0, trimEnd: 0, rule: null, watcher: 0, detaching: false },
        draw: { role: 'draw', el: null, objUrl: '', trimStart: 0, trimEnd: 0, rule: null, watcher: 0, detaching: false }
    };

    // 当前用户音乐库：{ mode: 'desktop'|'cache'|'none', dir: '', tracks: { idle: meta|null, draw: meta|null }, loaded: bool }
    var library = {
        mode: storeMode(),
        dir: '',
        tracks: { idle: null, draw: null },
        loaded: false
    };
    var pending = { idle: '', draw: '' };   // 每个角色正在进行的操作：'' | 'uploading' | 'removing'

    var masterVolume = FALLBACK_VOLUME;
    var hasStoredVolume = false;
    var abortCtrl = null;

    // ---------- 小工具 ----------

    function num(value, fallback, min, max) {
        var n = Number(value);
        if (!isFinite(n)) { n = fallback; }
        return Math.min(max, Math.max(min, n));
    }

    function formatSize(bytes) {
        var n = Number(bytes) || 0;
        if (n >= 1024 * 1024) { return (n / 1024 / 1024).toFixed(1) + ' MB'; }
        if (n >= 1024) { return Math.round(n / 1024) + ' KB'; }
        return n + ' B';
    }

    function isDesktop() {
        return window.__EASYCLASS_DESKTOP__ === true;
    }

    function storeMode() {
        if (window.__EASYCLASS_DESKTOP__ === true) { return 'desktop'; }
        if (window.caches && window.isSecureContext) { return 'cache'; }
        return 'none';
    }

    // 页面设置里有「本地保存」开关，关掉时不要偷偷写 localStorage
    function storageOK() {
        return !(typeof localStorageEnabled !== 'undefined' && localStorageEnabled === false);
    }

    // 抽选是否正在进行（shifouzaiyunxing 是 script.js 的顶层变量）
    function isDrawing() {
        return typeof shifouzaiyunxing !== 'undefined' && shifouzaiyunxing === true;
    }

    function showHint(message, title) {
        if (typeof showCustomAlert === 'function') {
            showCustomAlert(message, title || '背景音乐');
        } else {
            console.warn('[music]', message);
        }
    }

    function hasAnyTrack() {
        return !!(library.tracks.idle || library.tracks.draw);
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

    // ---------- 用户音乐存储：桌面端本地数据目录 / 网页端 Cache Storage ----------

    function cacheAvailable() {
        return !!(window.caches && window.isSecureContext);
    }

    function cacheKey(role) {
        return new URL('__randamer_user_music__/' + role, document.baseURI).href;
    }

    // 上一版内置音乐留下的缓存（v1 / v2）不再使用，顺手清掉，别把版权音频留在用户机器上
    function dropLegacyCaches() {
        if (!cacheAvailable()) { return; }
        for (var i = 0; i < LEGACY_CACHES.length; i++) {
            try { caches.delete(LEGACY_CACHES[i]); } catch (err) { /* 忽略 */ }
        }
    }

    function normalizeMeta(raw) {
        if (!raw || !(Number(raw.size) > 0)) { return null; }
        return {
            name: String(raw.name || ''),
            size: Number(raw.size) || 0,
            type: String(raw.type || 'audio/mpeg'),
            updatedAt: Number(raw.updatedAt) || 0
        };
    }

    async function readDesktopLibrary() {
        var resp = await fetch('/api/local-music/library', { cache: 'no-store' });
        var data = null;
        try { data = await resp.json(); } catch (err) { data = null; }
        if (!resp.ok || !data || data.success === false) {
            throw new Error((data && data.error) || ('读取本地音乐列表失败（HTTP ' + resp.status + '）'));
        }
        var out = { dir: data.dir || '', tracks: { idle: null, draw: null } };
        for (var i = 0; i < ROLES.length; i++) {
            var role = ROLES[i];
            out.tracks[role] = normalizeMeta(data.tracks && data.tracks[role]);
        }
        return out;
    }

    async function readCacheMeta(role) {
        if (!cacheAvailable()) { return null; }
        try {
            var cache = await caches.open(CACHE_NAME);
            var hit = await cache.match(cacheKey(role));
            if (!hit) { return null; }
            var rawName = hit.headers.get('X-File-Name') || '';
            var name = rawName;
            try { name = decodeURIComponent(rawName); } catch (err) { /* 保留原值 */ }
            var size = Number(hit.headers.get('X-File-Size')) || Number(hit.headers.get('Content-Length')) || 0;
            if (!size) {
                var whole = await hit.blob();
                size = whole.size;
            }
            if (!(size > 0)) { return null; }
            return {
                name: name || (ROLE_NAMES[role] + '.mp3'),
                size: size,
                type: hit.headers.get('Content-Type') || 'audio/mpeg',
                updatedAt: Number(hit.headers.get('X-Updated-At')) || 0
            };
        } catch (err) {
            console.warn('[music] 读取浏览器缓存音乐信息失败', err);
            return null;
        }
    }

    async function readLibrary() {
        var mode = storeMode();
        var info = { mode: mode, dir: '', tracks: { idle: null, draw: null }, loaded: true };
        try {
            if (mode === 'desktop') {
                var desk = await readDesktopLibrary();
                info.dir = desk.dir;
                info.tracks = desk.tracks;
            } else if (mode === 'cache') {
                for (var i = 0; i < ROLES.length; i++) {
                    info.tracks[ROLES[i]] = await readCacheMeta(ROLES[i]);
                }
            }
        } catch (err) {
            console.warn('[music] 读取本地音乐库失败', err);
        }
        return info;
    }

    async function refreshLibrary() {
        var next = await readLibrary();
        library.mode = next.mode;
        library.dir = next.dir;
        library.tracks = next.tracks;
        library.loaded = true;
        updateIdleTrim();
        renderManager();
        updateAria();
        return library;
    }

    async function saveTrack(role, file) {
        if (storeMode() === 'desktop') {
            var resp = await fetch('/api/local-music/file/' + role, {
                method: 'PUT',
                headers: {
                    'Content-Type': file.type || 'application/octet-stream',
                    'X-File-Name': encodeURIComponent(file.name || (role + '.mp3'))
                },
                body: file
            });
            var data = null;
            try { data = await resp.json(); } catch (err) { data = null; }
            if (!resp.ok || !data || data.success === false) {
                throw new Error((data && data.error) || ('上传失败（HTTP ' + resp.status + '）'));
            }
            return;
        }
        if (!cacheAvailable()) {
            throw new Error('当前浏览器不支持本地缓存，无法保存音乐');
        }
        var cache = await caches.open(CACHE_NAME);
        var headers = {
            'Content-Type': file.type || 'audio/mpeg',
            'X-File-Name': encodeURIComponent(file.name || (role + '.mp3')),
            'X-File-Size': String(file.size),
            'X-Updated-At': String(Date.now())
        };
        await cache.put(cacheKey(role), new Response(file, { headers: headers }));
    }

    async function deleteTrack(role) {
        if (storeMode() === 'desktop') {
            var resp = await fetch('/api/local-music/file/' + role, { method: 'DELETE' });
            var data = null;
            try { data = await resp.json(); } catch (err) { data = null; }
            if (!resp.ok || (data && data.success === false)) {
                throw new Error((data && data.error) || ('移除失败（HTTP ' + resp.status + '）'));
            }
            return;
        }
        if (!cacheAvailable()) { return; }
        var cache = await caches.open(CACHE_NAME);
        await cache.delete(cacheKey(role));
    }

    async function loadTrackBlob(role, signal) {
        if (storeMode() === 'desktop') {
            var init = { cache: 'no-store' };
            if (signal) { init.signal = signal; }
            var resp = await fetch('/api/local-music/file/' + role + '?t=' + Date.now(), init);
            if (resp.status === 404) { return null; }
            if (!resp.ok) {
                throw new Error('读取本地音乐失败（HTTP ' + resp.status + '）');
            }
            var blob = await resp.blob();
            return blob.size > 0 ? blob : null;
        }
        if (!cacheAvailable()) { return null; }
        var cache = await caches.open(CACHE_NAME);
        var hit = await cache.match(cacheKey(role));
        if (!hit) { return null; }
        var whole = await hit.blob();
        return whole.size > 0 ? whole : null;
    }

    // 用浏览器解码器确认文件确实是可播放音频，避免把损坏 / 伪装文件存进去
    function probeAudio(file) {
        return new Promise(function (resolve, reject) {
            var url = URL.createObjectURL(file);
            var audio = new Audio();
            var settled = false;
            var timer = setTimeout(function () {
                finish(false, new Error('音频解析超时，请换一个浏览器支持的格式（如 MP3 / WAV / OGG / M4A）'));
            }, 12000);
            function finish(ok, err) {
                if (settled) { return; }
                settled = true;
                clearTimeout(timer);
                audio.removeAttribute('src');
                try { audio.load(); } catch (e) { /* 忽略 */ }
                URL.revokeObjectURL(url);
                if (ok) { resolve(true); } else { reject(err); }
            }
            audio.preload = 'metadata';
            audio.addEventListener('loadedmetadata', function () { finish(true); });
            audio.addEventListener('error', function () {
                finish(false, new Error('无法解析该音频文件，请换一个浏览器支持的格式（如 MP3 / WAV / OGG / M4A）'));
            });
            audio.src = url;
        });
    }

    // ---------- 管理弹窗 ----------

    function renderManager() {
        if (els && els.tooltip) {
            els.tooltip.textContent = hasAnyTrack() ? '背景音乐' : '上传背景音乐';
        }
        if (!dom) { return; }
        if (dom.storageTip) {
            if (library.mode === 'desktop') {
                dom.storageTip.textContent = '音乐保存在 EasyClassDesktop 数据目录：' + (library.dir || 'data/randamer/music');
            } else if (library.mode === 'cache') {
                dom.storageTip.textContent = '音乐保存在当前浏览器的本地缓存（Cache Storage）中';
            } else {
                dom.storageTip.textContent = '当前浏览器不支持本地保存，无法保存上传的音乐';
            }
        }
        for (var i = 0; i < ROLES.length; i++) {
            var role = ROLES[i];
            var meta = library.tracks[role];
            var busyOp = pending[role];
            var cap = role === 'idle' ? 'Idle' : 'Draw';
            var row = document.querySelector('.music-track-row[data-role="' + role + '"]');
            var statusEl = document.getElementById('musicStatus' + cap);
            var pickBtn = document.querySelector('[data-music-pick="' + role + '"]');
            var removeBtn = document.querySelector('[data-music-remove="' + role + '"]');
            if (row) { row.classList.toggle('has-track', !!meta); }
            if (statusEl) {
                if (busyOp === 'uploading') {
                    statusEl.textContent = '上传中…';
                } else if (busyOp === 'removing') {
                    statusEl.textContent = '移除中…';
                } else if (meta) {
                    var ruleNote = (role === 'idle' && TRACKS.idle.rule && (TRACKS.idle.trimStart > 0 || TRACKS.idle.trimEnd > 0))
                        ? ' · 已自动应用剪辑规则' : '';
                    statusEl.textContent = meta.name + ' · ' + formatSize(meta.size) + ruleNote;
                } else {
                    statusEl.textContent = '未上传';
                }
            }
            if (pickBtn) {
                pickBtn.disabled = !!busyOp || library.mode === 'none';
                pickBtn.textContent = meta ? '更换文件' : '选择文件';
            }
            if (removeBtn) {
                removeBtn.disabled = !meta || !!busyOp;
            }
        }
    }

    function openManager() {
        if (!dom || !dom.modal) { return; }
        dom.modal.classList.add('show');
        refreshLibrary();
    }

    function closeManager() {
        if (dom && dom.modal) { dom.modal.classList.remove('show'); }
    }

    function validateUpload(file) {
        if (!file) { return '未选择文件'; }
        if (!(file.size > 0)) { return '音频文件为空，请选择有效的音频文件'; }
        if (file.size > MAX_UPLOAD_BYTES) { return '音频文件过大（上限 200 MB）'; }
        var typeOK = typeof file.type === 'string' && file.type.indexOf('audio/') === 0;
        if (!typeOK && !ALLOWED_AUDIO_EXT.test(file.name || '')) {
            return '不支持的音频格式，请选择 MP3 / WAV / OGG / M4A 等音频文件';
        }
        return '';
    }

    function stopPlayback() {
        loadSeq++;
        if (abortCtrl) {
            try { abortCtrl.abort(); } catch (err) { /* 忽略 */ }
            abortCtrl = null;
        }
        setState('off');
        stopIdleWatcher();
        detachSources();
        setProgress(0);
    }

    async function handlePick(role, file) {
        if (!ROLE_NAMES[role] || !file || pending[role]) { return; }
        var problem = validateUpload(file);
        if (problem) {
            showHint(problem, '背景音乐');
            return;
        }
        pending[role] = 'uploading';
        renderManager();
        try {
            await probeAudio(file);
            await saveTrack(role, file);
            stopPlayback();
            await refreshLibrary();
            showHint('已保存' + ROLE_NAMES[role] + '：' + file.name, '背景音乐');
        } catch (err) {
            console.error('[music] 保存音乐失败', err);
            var msg = (err && err.message) ? err.message : '保存音乐失败';
            if (err && err.name === 'QuotaExceededError') {
                msg = '浏览器本地缓存空间不足，无法保存该音频文件';
            }
            showHint(msg, '背景音乐');
        } finally {
            pending[role] = '';
            renderManager();
        }
    }

    async function handleRemove(role) {
        if (!ROLE_NAMES[role] || pending[role]) { return; }
        if (!library.tracks[role]) { return; }
        pending[role] = 'removing';
        renderManager();
        try {
            await deleteTrack(role);
            stopPlayback();
            await refreshLibrary();
            showHint('已移除' + ROLE_NAMES[role], '背景音乐');
        } catch (err) {
            console.error('[music] 移除音乐失败', err);
            showHint((err && err.message) ? err.message : '移除音乐失败', '背景音乐');
        } finally {
            pending[role] = '';
            renderManager();
        }
    }

    // ---------- 播放列表配置（音量 / 等待曲掐头去尾） ----------

    function normalizeTrack(raw) {
        var cfg = raw || {};
        var file = (typeof cfg.file === 'string') ? cfg.file.trim() : '';
        return {
            file: file,
            title: (typeof cfg.title === 'string' && cfg.title) ? cfg.title : file,
            artist: (typeof cfg.artist === 'string') ? cfg.artist.trim() : '',
            size: Number(cfg.size) || 0,
            trimStart: Math.max(0, Number(cfg.trimStart) || 0),
            trimEnd: Math.max(0, Number(cfg.trimEnd) || 0)
        };
    }

    function baseName(name) {
        return String(name || '').replace(/^.*[\\/]/, '').trim().toLowerCase();
    }

    // 去掉扩展名、大小写、空格与标点后再比较，兼容用户重命名后的文件
    function nameKey(name) {
        return baseName(name).replace(/\.[^.]+$/, '').replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
    }

    function matchesRule(cfg, fileName) {
        if (!cfg) { return false; }
        var name = baseName(fileName);
        var key = nameKey(fileName);
        if (!name || !key) { return false; }
        var fileKey = nameKey(cfg.file);
        if (cfg.file && (name === baseName(cfg.file) || (fileKey && key === fileKey))) { return true; }
        var titleKey = nameKey(cfg.title);
        if (titleKey && key === titleKey) { return true; }
        var artistKey = nameKey(cfg.artist);
        if (titleKey && artistKey && key.indexOf(titleKey) !== -1 && key.indexOf(artistKey) !== -1) { return true; }
        return false;
    }

    // 根据用户上传的文件名匹配 playlist.json 里的内置曲目规则，自动应用掐头去尾
    function updateIdleTrim() {
        var meta = library.tracks.idle;
        var rule = null;
        if (meta) {
            for (var i = 0; i < ROLES.length; i++) {
                if (matchesRule(playlistTracks[ROLES[i]], meta.name)) {
                    rule = playlistTracks[ROLES[i]];
                    break;
                }
            }
        }
        TRACKS.idle.rule = rule;
        TRACKS.idle.trimStart = rule ? rule.trimStart : 0;
        TRACKS.idle.trimEnd = rule ? rule.trimEnd : 0;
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
                playlistTracks.idle = normalizeTrack(tracks.idle);
                playlistTracks.draw = normalizeTrack(tracks.draw);
                updateIdleTrim();
                if (!hasStoredVolume) {
                    masterVolume = num(data && data.defaultVolume, FALLBACK_VOLUME, 0, 1);
                    paintRange();
                }
                playlistReady = true;
                return true;
            })
            .catch(function (err) {
                // 配置读取失败不阻塞用户上传与播放，用默认音量继续
                console.warn('[music] 读取播放列表配置失败，使用默认配置', err);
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

    function detachSources() {
        for (var i = 0; i < ROLES.length; i++) {
            var t = TRACKS[ROLES[i]];
            t.detaching = true;
            if (t.el) {
                try { t.el.pause(); } catch (err) { /* 忽略 */ }
                t.el.removeAttribute('src');
            }
            if (t.objUrl) {
                try { URL.revokeObjectURL(t.objUrl); } catch (err) { /* 忽略 */ }
                t.objUrl = '';
            }
        }
        // 等本轮 error 事件派发完再恢复监听
        setTimeout(function () {
            TRACKS.idle.detaching = false;
            TRACKS.draw.detaching = false;
        }, 0);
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
        if (!t.el || !t.el.src) { return; }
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
        if (!t.el || !t.el.src) { return; }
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
        if (state === 'off' || (track && track.detaching)) { return; }
        console.warn('[music] 音频出错', track && track.role,
            track && track.el && track.el.error);
        setState('off');
        stopIdleWatcher();
        pauseIdle();
        pauseDraw();
        showHint('音频播放失败，可能是文件损坏或格式不被支持，请重新上传。');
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
                : (state === 'loading' ? '取消加载背景音乐'
                    : (hasAnyTrack() ? '开启背景音乐' : '上传背景音乐')));
    }

    function setState(next) {
        state = next;
        if (!els || !els.container) { return; }
        els.container.classList.toggle('is-loading', next === 'loading');
        els.container.classList.toggle('is-on', next === 'on');
        updateAria();
    }

    function cancelLoad() {
        loadSeq++;
        if (abortCtrl) {
            try { abortCtrl.abort(); } catch (err) { /* 忽略 */ }
            abortCtrl = null;
        }
        if (state === 'loading') {
            setState('off');
            setProgress(0);
        }
    }

    // ---------- 开关 ----------

    async function enable() {
        if (busy || state !== 'off') { return; }
        busy = true;
        loadSeq++;
        var seq = loadSeq;
        stopIdleWatcher();
        try {
            await loadPlaylist();
            await refreshLibrary();
            if (seq !== loadSeq) { return; }
            if (!hasAnyTrack()) {
                openManager();
                showHint('还没有可播放的背景音乐，请先上传自己的音频文件。', '背景音乐');
                return;
            }

            setState('loading');
            setProgress(0.1);
            abortCtrl = (typeof AbortController === 'function') ? new AbortController() : null;
            var signal = abortCtrl ? abortCtrl.signal : undefined;

            var blobs = {};
            var roles = [];
            for (var r = 0; r < ROLES.length; r++) {
                if (library.tracks[ROLES[r]]) { roles.push(ROLES[r]); }
            }
            for (var i = 0; i < roles.length; i++) {
                var role = roles[i];
                var blob = await loadTrackBlob(role, signal);
                if (seq !== loadSeq) { return; }
                if (blob && blob.size > 0) { blobs[role] = blob; }
                setProgress(0.1 + 0.8 * (i + 1) / roles.length);
            }
            if (!blobs.idle && !blobs.draw) {
                throw new Error('本地保存的音乐读取失败，请重新上传');
            }

            detachSources();
            if (blobs.idle) { attachSource(TRACKS.idle, blobs.idle); }
            if (blobs.draw) { attachSource(TRACKS.draw, blobs.draw); }
            else if (blobs.idle) { attachSource(TRACKS.draw, blobs.idle); }

            setProgress(1);
            setState('on');
            applyVolume();

            // 正好在抽选中开启：直接放抽中曲，抽完再回到等待曲
            if (isDrawing()) {
                if (TRACKS.draw.el && TRACKS.draw.el.src) { await playDraw(); }
                else { await playIdle(); }
            } else {
                await playIdle();
            }
        } catch (err) {
            setState('off');
            setProgress(0);
            detachSources();
            if (err && err.name === 'AbortError') {
                // 用户主动取消加载，静默收尾
            } else if (seq === loadSeq) {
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
        if (!library.loaded) {
            refreshLibrary().then(function () {
                if (!hasAnyTrack()) { openManager(); }
                else { enable(); }
            });
            return;
        }
        if (!hasAnyTrack()) {
            openManager();
            return;
        }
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

    function bindManager() {
        var modal = document.getElementById('music-modal');
        var fileInput = document.getElementById('musicFileInput');
        if (!modal) { return; }
        dom = {
            modal: modal,
            fileInput: fileInput,
            closeBtn: document.getElementById('musicModalClose'),
            storageTip: document.getElementById('musicStorageTip')
        };

        if (dom.closeBtn) {
            dom.closeBtn.addEventListener('click', closeManager);
        }
        modal.addEventListener('click', function (e) {
            if (e.target === modal) { closeManager(); }
        });
        document.addEventListener('keydown', function (e) {
            if ((e.key === 'Escape' || e.keyCode === 27) && modal.classList.contains('show')) {
                closeManager();
            }
        });

        var pickBtns = modal.querySelectorAll('[data-music-pick]');
        for (var i = 0; i < pickBtns.length; i++) {
            pickBtns[i].addEventListener('click', function () {
                var role = this.getAttribute('data-music-pick');
                if (!ROLE_NAMES[role] || !fileInput) { return; }
                fileInput.setAttribute('data-role', role);
                fileInput.value = '';
                fileInput.click();
            });
        }
        var removeBtns = modal.querySelectorAll('[data-music-remove]');
        for (var j = 0; j < removeBtns.length; j++) {
            removeBtns[j].addEventListener('click', function () {
                handleRemove(this.getAttribute('data-music-remove'));
            });
        }
        if (fileInput) {
            fileInput.addEventListener('change', function () {
                var role = fileInput.getAttribute('data-role');
                var file = fileInput.files && fileInput.files[0];
                fileInput.value = '';
                if (role && file) { handlePick(role, file); }
            });
        }

        var manageBtn = document.getElementById('manage-music-btn');
        if (manageBtn) {
            manageBtn.addEventListener('click', function (e) {
                if (e && typeof e.preventDefault === 'function') { e.preventDefault(); }
                openManager();
            });
        }
    }

    function init() {
        var container = document.getElementById('musicDockContainer');
        var ball = document.getElementById('musicBall');
        var water = document.getElementById('musicWater');
        var range = document.getElementById('musicVolume');
        if (!container || !ball || !water || !range) { return; }

        els = {
            container: container,
            ball: ball,
            water: water,
            range: range,
            tooltip: container.querySelector('.tooltip-bubble')
        };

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

        bindManager();
        dropLegacyCaches();
        updateAria();
        refreshLibrary();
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
