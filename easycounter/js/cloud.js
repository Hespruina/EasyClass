/*
 * EasyCounter 数据层（2026-12 增量同步版；桌面端支持本地/云端双来源）
 *
 * 浏览器不保存任何计票数据（名单 / 票数 / 排名），全部以 counter.db 为准：
 *   - 点击时本地先 +1，操作进 outbox 队列，单请求串行批量提交；
 *   - 每次提交带 `device_id + seq`，服务端按序号幂等去重：请求丢了就重发，
 *     不会重复计票；
 *   - WebSocket 推送的是**增量**「谁加减了多少票」而不是整份快照，
 *     接收方按 revision 水位连续应用；接不上就发 state_request 补快照；
 *   - revision 单调递增，只接受比本地更新的快照，网络乱序不会回退。
 *
 * 显示值 = 服务器权威值 + outbox 里未确认的增量。服务端回执带回每笔操作
 * 的最终票数，销账后显示值不会忽大忽小；失败不再清空队列，而是退避重发。
 *
 * 本机 sessionStorage 只放设备标识、序号与待发队列（按标签页隔离，
 * 刷新页面仍保留）；localStorage 只剩 UI 偏好（搜索模式 / 主题）。
 */

// ==================== 桌面端（EasyClassDesktop）环境辅助 ====================

function isDesktopApp() {
    return !!(window.ECDesktop && window.ECDesktop.isDesktop);
}

// 桌面端：云端是否可用（不可用时只使用本地数据）
function isDesktopCloudAvailable() {
    if (!isDesktopApp()) return true;
    if (typeof window.ECDesktop.isCloudAvailable === 'function') {
        return !!window.ECDesktop.isCloudAvailable();
    }
    return true;
}

// 桌面端显式来源请求（不受当前活动数据源影响）；非桌面端返回 null
function desktopFetchSourceJson(source, subpath, init) {
    if (!isDesktopApp() || typeof window.ECDesktop.fetchSourceJson !== 'function') return null;
    return window.ECDesktop.fetchSourceJson(source === 'local' ? 'local' : 'cloud', subpath, init);
}

// 桌面端统一名单；非桌面端返回 null
function desktopGetUnifiedLists(options) {
    if (!isDesktopApp() || typeof window.ECDesktop.getUnifiedLists !== 'function') return null;
    const opts = Object.assign({}, options || {});
    if (opts.forSource === 'local' && opts.includeCloudForLocal === undefined) {
        opts.includeCloudForLocal = isDesktopCloudAvailable();
    }
    return window.ECDesktop.getUnifiedLists(opts);
}

function waitDesktopReady() {
    if (!isDesktopApp() || !window.ECDesktop.ready ||
        typeof window.ECDesktop.ready.then !== 'function') {
        return Promise.resolve(null);
    }
    return Promise.resolve(window.ECDesktop.ready).catch(function () { return null; });
}

// 等待首次云端可用性探测完成，避免云端不可用时仍发出云端请求
function waitDesktopCloudStatus() {
    if (!isDesktopApp()) return Promise.resolve(true);
    const d = window.ECDesktop;
    if (!d.cloudReady || typeof d.cloudReady.then !== 'function') {
        return Promise.resolve(isDesktopCloudAvailable());
    }
    return Promise.resolve(d.cloudReady).catch(function () {}).then(function () {
        return isDesktopCloudAvailable();
    });
}

function desktopSourceBadgeHtml(source) {
    if (isDesktopApp() && window.ECDesktop && typeof window.ECDesktop.sourceBadgeHtml === 'function') {
        return window.ECDesktop.sourceBadgeHtml(source === 'local' ? 'local' : 'cloud');
    }
    const s = source === 'local' ? 'local' : 'cloud';
    return '<span class="ec-source-badge ec-source-' + s + '">' + (s === 'local' ? '本地' : '云端') + '</span>';
}

const CloudSync = (function () {
    'use strict';

    const HEARTBEAT_INTERVAL = 5000;   // 与后端 counter_hub 一致
    // 断线重连节奏（与易积分 / 易排座 / 易任务 / 易点名一致）：
    // 第 1 次立刻重连，之后 1s 起翻倍封顶 2s，连续失败超 10 次则固定每 1s 试一次
    const RETRY_BURST = 10;
    const RETRY_STEP = 1000;
    const RETRY_CAP = 2000;
    const RETRY_STEADY = 1000;

    const MAX_BATCH = 25;              // 单次最多提交多少笔操作
    const MAX_OUTBOX = 500;            // 待发队列上限，防止异常时无限增长
    const DEVICE_KEY = 'ec.device';
    const SEQ_PREFIX = 'ec.seq.';
    const OUTBOX_PREFIX = 'ec.outbox.';

    function apiBase() {
        const pathname = window.location.pathname;
        const dir = pathname.substring(0, pathname.lastIndexOf('/') + 1);
        return new URL(dir + '../easycore/', window.location.origin).href;
    }

    function wsUrl(taskId) {
        const base = apiBase();                       // https://host/easycore/
        const url = new URL('api/counter/ws', base);
        url.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        if (taskId) url.searchParams.set('task_id', String(taskId));
        return url.href;
    }

    async function api(path, options) {
        await waitDesktopReady();
        const opts = options || {};
        const init = {
            method: opts.method || 'GET',
            credentials: 'include',
            headers: { 'Accept': 'application/json' }
        };
        if (opts.body !== undefined) {
            init.headers['Content-Type'] = 'application/json';
            init.body = JSON.stringify(opts.body);
        }
        let response;
        try {
            response = await fetch(apiBase() + path, init);
        } catch (e) {
            throw new Error('网络异常，请检查连接');
        }
        let data = null;
        try { data = await response.json(); } catch (e) { /* 非 JSON 响应 */ }
        if (!response.ok) {
            const msg = (data && (data.error || data.message)) || ('HTTP ' + response.status);
            const err = new Error(msg);
            err.status = response.status;
            err.code = data && data.code;
            throw err;
        }
        return data || {};
    }

    let revision = 0;
    let taskId = null;                 // 当前订阅的任务；null = 只订阅任务列表
    let socket = null;
    let connId = null;                 // 本机这条 WS 连接的 id（hello 下发）
    let pingTimer = null;
    let reconnectTimer = null;
    let dropFails = 0;                 // 连续失败次数，连上即清零
    let closedByUs = false;
    let namesSignature = '';

    /* 第 n 次重试前该等多久：首次 0ms（掉线立刻重连） */
    function nextRetryDelay() {
        dropFails += 1;
        if (dropFails === 1) return 0;
        if (dropFails > RETRY_BURST) return RETRY_STEADY;
        return Math.min(RETRY_STEP * Math.pow(2, dropFails - 2), RETRY_CAP);
    }

    // ---------- 设备标识与序号（幂等键） ----------
    // 每个标签页一个 device_id（sessionStorage：刷新保留、多标签页互不干扰）；
    // 序号按任务递增，服务端记录每个设备在每个任务上应用到的最大 seq。
    let deviceId = null;
    let seqCounter = 0;

    function ensureDeviceId() {
        if (deviceId) return deviceId;
        try {
            deviceId = sessionStorage.getItem(DEVICE_KEY);
        } catch (e) { deviceId = null; }
        if (!deviceId) {
            deviceId = 'd' + Math.random().toString(36).slice(2, 10) +
                       Date.now().toString(36);
            try { sessionStorage.setItem(DEVICE_KEY, deviceId); } catch (e) { /* 忽略 */ }
        }
        return deviceId;
    }

    // 桌面端本地任务与云端任务可能使用相同的数字 id：按活动数据源隔离本地缓存键
    function sourceKeyPrefix() {
        if (typeof isDesktopApp === 'function' && isDesktopApp() && window.ECDesktop &&
            typeof window.ECDesktop.getActiveSource === 'function') {
            return window.ECDesktop.getActiveSource() === 'local' ? 'local.' : 'cloud.';
        }
        return '';
    }
    function seqKey() { return SEQ_PREFIX + sourceKeyPrefix() + (taskId == null ? 'list' : taskId); }
    function outboxKey() { return OUTBOX_PREFIX + sourceKeyPrefix() + (taskId == null ? 'list' : taskId); }

    function loadSeq() {
        try {
            seqCounter = Number(sessionStorage.getItem(seqKey())) || 0;
        } catch (e) { seqCounter = 0; }
    }

    function nextSeq() {
        seqCounter += 1;
        try { sessionStorage.setItem(seqKey(), String(seqCounter)); } catch (e) { /* 忽略 */ }
        return seqCounter;
    }

    // ---------- 待发队列（outbox） ----------
    // 显示值 = 服务器权威值 + 尚未确认的增量。点击先入队并本地生效；
    // 提交成功后按 seq 销账；失败保留队列退避重发，由服务端幂等去重兜底。
    let outbox = [];                   // [{ seq, op, name }]
    let inFlight = false;
    let retryTimer = null;
    let retryDelay = 500;
    let flushToken = 0;

    function persistOutbox() {
        try {
            if (outbox.length) sessionStorage.setItem(outboxKey(), JSON.stringify(outbox));
            else sessionStorage.removeItem(outboxKey());
        } catch (e) { /* 隐私模式 / 容量超限：只保留内存队列 */ }
    }

    function loadOutbox() {
        outbox = [];
        try {
            const raw = sessionStorage.getItem(outboxKey());
            const parsed = raw ? JSON.parse(raw) : null;
            if (Array.isArray(parsed)) {
                outbox = parsed.filter(function (o) {
                    return o && typeof o.seq === 'number' && typeof o.name === 'string';
                });
            }
        } catch (e) { outbox = []; }
        if (seqCounter < outbox.reduce(function (m, o) { return Math.max(m, o.seq); }, 0)) {
            seqCounter = outbox.reduce(function (m, o) { return Math.max(m, o.seq); }, 0);
        }
    }

    function pendingFor(name) {
        let d = 0;
        outbox.forEach(function (o) {
            if (o.name === name) d += o.op === 'sub' ? -1 : 1;
        });
        return d;
    }

    function pendingTotal() {
        let d = 0;
        outbox.forEach(function (o) { d += o.op === 'sub' ? -1 : 1; });
        return d;
    }

    // ---------- 服务器权威值 ----------
    let serverVotes = {};              // 最近一次权威值的票数（不含 outbox）
    let serverTotal = 0;
    let nameIndex = new Map();         // 姓名 -> 下标，千人名单下避免 O(n²) 查找

    function rebuildNameIndex() {
        nameIndex = new Map();
        appState.namesData.forEach(function (item, idx) {
            if (item && !nameIndex.has(item.name)) nameIndex.set(item.name, idx);
        });
    }

    function shownVote(name) {
        return (serverVotes[name] || 0) + pendingFor(name);
    }

    function setShown(name) {
        const idx = nameIndex.get(name);
        if (idx === undefined) return;
        const shown = shownVote(name);
        appState.votes[name] = shown;
        const el = document.getElementById('score-' + idx);
        if (!el) return;
        if (el.innerText !== String(shown)) el.innerText = shown;
        if (shown > 10) el.classList.add('high-score');
        else el.classList.remove('high-score');
    }

    // 排名与总数按时间窗节流：千人名单下逐次重排会拖慢连点手感
    let listPaintPending = false;
    function scheduleListPaint() {
        if (listPaintPending) return;
        listPaintPending = true;
        setTimeout(function () {
            listPaintPending = false;
            if (typeof updateRankList === 'function') updateRankList();
            if (typeof updateTotal === 'function') updateTotal();
        }, 120);
    }

    function repaintVotes(names) {
        const list = names && names.length
            ? names
            : appState.namesData.map(function (i) { return i.name; });
        list.forEach(setShown);
        appState.totalVotes = serverTotal + pendingTotal();
        scheduleListPaint();
    }

    function signature(state) {
        const names = (state && state.namesData) || [];
        return names.map(function (i) { return i.name; }).join('\u0001');
    }

    function paint(state, force) {
        const s = state || {};
        const changedNames = force || signature(s) !== namesSignature;
        namesSignature = signature(s);

        appState.namesData = Array.isArray(s.namesData) ? s.namesData : [];
        appState.groupedByLetter = s.groupedByLetter || {};
        appState.availableLetters = Array.isArray(s.availableLetters) ? s.availableLetters : [];
        rebuildNameIndex();

        // 记录权威值，再叠加 outbox 里未确认的增量得到显示值
        serverVotes = (s.votes && typeof s.votes === 'object') ? s.votes : {};
        serverTotal = Number(s.totalVotes) || 0;
        appState.namesData.forEach(function (item) {
            if (typeof serverVotes[item.name] !== 'number') serverVotes[item.name] = 0;
        });
        appState.votes = {};
        appState.namesData.forEach(function (item) {
            appState.votes[item.name] = shownVote(item.name);
        });
        appState.totalVotes = serverTotal + pendingTotal();

        if (changedNames && typeof renderGrid === 'function') {
            renderGrid();
        } else {
            appState.namesData.forEach(function (item, idx) {
                const el = document.getElementById('score-' + idx);
                if (!el) return;
                const shown = appState.votes[item.name];
                // 值没变就不写 DOM：响应/广播风暴下不再有无谓的重绘闪烁
                if (el.innerText !== String(shown)) el.innerText = shown;
                if (shown > 10) el.classList.add('high-score');
                else el.classList.remove('high-score');
            });
        }
        if (typeof updateRankList === 'function') updateRankList(!!changedNames);
        if (typeof updateTotal === 'function') updateTotal();
        if (changedNames && typeof updateLetterGrid === 'function') updateLetterGrid();
        if (changedNames && typeof updateQuickSearchGrid === 'function') updateQuickSearchGrid();
    }

    function acceptTask(task, force) {
        if (!task || !task.state) return false;
        const rev = Number(task.revision) || 0;
        if (!force && rev <= revision) return false;   // 只接受更新的权威快照
        revision = rev;
        paint(task.state, force);
        if (typeof onCloudTaskUpdated === 'function') onCloudTaskUpdated(task);
        return true;
    }

    // WS 快照回带的 device_seq：<= 它的队列项其实已经落库，直接销账
    function dropAcked(deviceSeq, deviceRevision) {
        if (typeof deviceSeq !== 'number') return;
        // 快照版本还没追上这台设备最后一次应用的操作：它可能不包含那几票，先不销账
        if (typeof deviceRevision === 'number' && revision < deviceRevision) return;
        const before = outbox.length;
        outbox = outbox.filter(function (o) { return o.seq > deviceSeq; });
        if (outbox.length !== before) {
            persistOutbox();
            repaintVotes();
        }
    }

    function setSyncStatus(text, kind) {
        const el = document.getElementById('taskSyncStatus');
        if (!el) return;
        el.textContent = text || '';
        el.dataset.kind = kind || 'ok';
        const inner = document.getElementById('countingSyncStatus');
        if (inner) {
            inner.textContent = text || '';
            inner.dataset.kind = kind || 'ok';
        }
    }

    function updateStatusAfterSettle() {
        if (!outbox.length) {
            if (socket && socket.readyState === WebSocket.OPEN) {
                setSyncStatus('实时同步已连接', 'ok');
            }
            return;
        }
        setSyncStatus('有 ' + outbox.length + ' 条操作待同步…', 'warn');
    }

    // ---------- REST ----------

    function listTasks() { return api('api/counter/tasks'); }
    function createTask(name, names, listId) {
        const body = { name: name, names: names };
        // 来自云名单时一并提交 list_id：服务端会把这次计票与该名单绑定（跟随名单）
        if (listId) body.list_id = listId;
        return api('api/counter/tasks', { method: 'POST', body: body });
    }
    function getTask(id) { return api('api/counter/tasks/' + id); }
    function renameTask(id, name) {
        return api('api/counter/tasks/' + id, { method: 'PUT', body: { name: name } });
    }
    // 编辑信息 / 换绑名单（PUT 支持 name 与 list_id；list_id 为 null 表示解绑）
    function updateTask(id, patch) {
        return api('api/counter/tasks/' + id, { method: 'PUT', body: patch || {} });
    }
    function deleteTask(id) { return api('api/counter/tasks/' + id, { method: 'DELETE' }); }

    // reset / set_names 这类「绝对操作」：覆盖掉在途的加/减票，单笔提交
    async function op(operation, extra, seq) {
        if (!taskId) throw new Error('当前没有打开的计票任务');
        const body = Object.assign({ op: operation }, extra || {});
        body.seq = seq;
        body.device_id = ensureDeviceId();
        // 带上自己的 WS 连接 id：服务端广播跳过本机，彻底不回声
        if (connId) body.conn_id = connId;
        const data = await api('api/counter/tasks/' + taskId + '/ops',
                               { method: 'POST', body: body });
        if (data && data.task) {
            acceptTask(data.task, false);
        } else if (data && typeof data.revision === 'number' && data.revision > revision) {
            revision = data.revision;
        }
        outbox = outbox.filter(function (o) { return o.seq > seq; });
        persistOutbox();
        repaintVotes();
        return data ? data.task : null;
    }

    // 点击零延迟：先入队并本地生效，flush 负责批量提交与失败重发。
    function vote(name, operation) {
        if (!taskId) return;
        if (outbox.length >= MAX_OUTBOX) {
            // 极端堆积（长时间离网）时不能悄悄丢掉队首：序号会断层，
            // 后续操作必然被判「不连续」。整队作废并以云端为准重新对齐。
            outbox = [];
            persistOutbox();
            if (typeof showCustomAlert === 'function') {
                showCustomAlert('离线操作过多，已以云端数据重新对齐');
            }
            refreshCurrent(true).catch(function () {});
            return;
        }
        const seq = nextSeq();
        outbox.push({ seq: seq, op: operation === 'sub' ? 'sub' : 'add', name: name });
        persistOutbox();
        repaintVotes([name]);
        flush();
    }

    function resetVotes() {
        if (!taskId) return;
        outbox = [];               // 清空是绝对操作，未确认的加减一并作废
        persistOutbox();
        const seq = nextSeq();
        return op('reset', null, seq).catch(function (e) {
            if (typeof showCustomAlert === 'function') {
                showCustomAlert('保存失败：' + (e && e.message ? e.message : '网络异常'));
            }
            outbox = [];
            persistOutbox();
            return refreshCurrent(true).catch(function () {});
        });
    }

    function setNames(names) {
        if (!taskId) return Promise.reject(new Error('当前没有打开的计票任务'));
        outbox = [];               // 改名单会重置票数，在途增量同样作废
        persistOutbox();
        const seq = nextSeq();
        return op('set_names', { names: names }, seq).catch(function (e) {
            outbox = [];
            persistOutbox();
            // 失败后以云端为准整刷，然后把错误抛给调用方（编辑名单弹窗要提示）
            return refreshCurrent(true).catch(function () {}).then(function () { throw e; });
        });
    }

    async function refreshCurrent(force) {
        if (!taskId) return;
        const data = await getTask(taskId);
        acceptTask(data.task, !!force);
        return data.task;
    }

    // ---------- 批量提交 ----------

    function scheduleFlushRetry() {
        if (retryTimer) return;
        retryTimer = setTimeout(function () {
            retryTimer = null;
            retryDelay = Math.min(retryDelay * 2, 5000);
            flush();
        }, retryDelay);
    }

    function flush() {
        if (!taskId || inFlight || !outbox.length) return;
        const token = ++flushToken;
        const sentTask = taskId;
        const batch = outbox.slice(0, MAX_BATCH);
        inFlight = true;

        const body = {
            ops: batch.map(function (o) { return { seq: o.seq, op: o.op, name: o.name }; }),
            device_id: ensureDeviceId()
        };
        if (connId) body.conn_id = connId;

        api('api/counter/tasks/' + taskId + '/ops', { method: 'POST', body: body })
            .then(function (data) {
                if (token !== flushToken || sentTask !== taskId) return;
                inFlight = false;
                retryDelay = 500;
                settleBatch(batch, data || {});
                if (outbox.length) flush();
                else updateStatusAfterSettle();
            })
            .catch(function (e) {
                if (token !== flushToken || sentTask !== taskId) return;
                inFlight = false;
                if (e && e.status >= 400 && e.status < 500) {
                    // 序号分叉 / 姓名已不在名单 / 任务被删：重试没有意义，整刷对齐
                    outbox = [];
                    persistOutbox();
                    if (e.status === 409 && typeof showCustomAlert === 'function') {
                        showCustomAlert('同步序号异常，已重新对齐云端数据');
                    }
                    refreshCurrent(true).catch(function () {});
                    return;
                }
                setSyncStatus('有 ' + outbox.length + ' 条操作待同步，正在重试…', 'warn');
                scheduleFlushRetry();
            });
    }

    // 提交成功：销账 + 按 revision 把权威结果并入本地
    function settleBatch(batch, data) {
        const sent = {};
        batch.forEach(function (o) { sent[o.seq] = true; });
        const before = outbox.length;
        outbox = outbox.filter(function (o) { return !sent[o.seq]; });
        if (outbox.length !== before) persistOutbox();

        const acks = Array.isArray(data.ops) ? data.ops : [];
        const from = Number(data.from_revision) || 0;
        const to = Number(data.revision) || 0;

        if (data.task) {
            // reset / set_names：整份快照是权威
            acceptTask(data.task, false);
            repaintVotes();
            return;
        }

        if (from && from === revision + 1) {
            acks.forEach(function (ack) {
                if (!ack || ack.duplicate) return;
                if (typeof ack.name === 'string' && typeof ack.count === 'number') {
                    serverVotes[ack.name] = ack.count;
                }
            });
            revision = to;
            if (typeof data.total_votes === 'number') serverTotal = data.total_votes;
            repaintVotes(acks.map(function (a) { return a && a.name; }).filter(Boolean));
        } else if (!from) {
            // 整批都是重发：票数早已落库，用回执里的当前票数校准显示
            if (to === revision) {
                acks.forEach(function (ack) {
                    if (ack && typeof ack.name === 'string' &&
                            typeof ack.count === 'number') {
                        serverVotes[ack.name] = ack.count;
                    }
                });
                if (typeof data.total_votes === 'number') serverTotal = data.total_votes;
                repaintVotes();
            } else if (to > revision) {
                requestState();
            }
        } else if (from > revision + 1) {
            // 本机落后于云端：补一次整份快照
            requestState();
        }
        // from <= revision：本机已经更新过，忽略回执里的值，销账即可
    }

    // ---------- WebSocket ----------

    function send(payload) {
        if (socket && socket.readyState === WebSocket.OPEN) {
            try { socket.send(JSON.stringify(payload)); } catch (e) { /* 忽略 */ }
        }
    }

    function requestState() {
        send({ type: 'state_request' });
    }

    function sendDevice() {
        send({ type: 'device', device_id: ensureDeviceId(), proto: 2 });
    }

    function stopPing() {
        if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    }

    function startPing() {
        stopPing();
        pingTimer = setInterval(function () { send({ type: 'ping', ts: Date.now() }); },
                                HEARTBEAT_INTERVAL);
    }

    function scheduleReconnect() {
        if (closedByUs || reconnectTimer) return;
        setSyncStatus('连接已断开，正在重连…', 'warn');
        reconnectTimer = setTimeout(function () {
            reconnectTimer = null;
            connect(taskId, true);
        }, nextRetryDelay());
    }

    function connect(nextTaskId, isReconnect) {
        // 桌面端：等待适配层就绪后再建连，确保 WebSocket 地址按活动数据源正确改写
        if (window.ECDesktop && window.ECDesktop.ready && typeof window.ECDesktop.ready.then === 'function') {
            window.ECDesktop.ready.then(function () {
                connectNow(nextTaskId, isReconnect);
            });
            return;
        }
        connectNow(nextTaskId, isReconnect);
    }

    function connectNow(nextTaskId, isReconnect) {
        const id = (nextTaskId === undefined) ? taskId : nextTaskId;
        const nextId = id || null;
        const switching = nextId !== taskId;
        closedByUs = false;
        if (!isReconnect) {
            if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
            dropFails = 0;
            if (socket) {
                try { socket.onclose = null; socket.close(); } catch (e) { /* 忽略 */ }
            }
        }
        if (switching) {
            // 换任务 / 首次进入：失效旧的提交请求，按任务恢复序号与待发队列
            flushToken += 1;
            inFlight = false;
            connId = null;
            if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
            retryDelay = 500;
            outbox = [];
        }
        taskId = nextId;
        ensureDeviceId();
        if (switching) {
            if (taskId) {
                loadSeq();
                loadOutbox();
                if (outbox.length) {
                    repaintVotes();
                    flush();
                }
            } else {
                seqCounter = 0;
            }
        }

        let ws;
        try { ws = new WebSocket(wsUrl(taskId)); }
        catch (e) {
            setSyncStatus('无法建立实时连接', 'warn');
            scheduleReconnect();
            return;
        }
        socket = ws;

        ws.onopen = function () {
            dropFails = 0;
            setSyncStatus('实时同步已连接', 'ok');
            // 先声明协议版本与设备标识，再要快照（服务端会回带 device_seq）
            sendDevice();
            send({ type: taskId ? 'state_request' : 'tasks_request' });
            startPing();
            if (outbox.length) flush();
        };
        ws.onmessage = function (event) {
            let msg;
            try { msg = JSON.parse(event.data); } catch (e) { return; }
            if (!msg || typeof msg !== 'object') return;
            switch (msg.type) {
                case 'ping':
                    send({ type: 'pong', ts: msg.ts });
                    break;
                case 'pong':
                    break;
                case 'hello':
                    // 记下本机连接 id：计票操作带给服务端，广播据此跳过本机
                    if (msg.conn_id) connId = msg.conn_id;
                    break;
                case 'state':
                    if (taskId && msg.task && Number(msg.task.id) === Number(taskId)) {
                        acceptTask(msg.task, false);
                        if (typeof msg.device_seq === 'number') {
                            dropAcked(msg.device_seq, msg.device_revision);
                        }
                    }
                    break;
                case 'ops':
                    if (taskId && Number(msg.task_id) === Number(taskId)) {
                        applyOps(msg);
                    }
                    break;
                case 'votes_changed':
                    // 只停在任务列表页时：卡片上的「已投票」就地更新，不整列表重拉
                    if (!taskId && typeof onCloudVotesChanged === 'function') {
                        onCloudVotesChanged(msg.task_id, msg.total_votes);
                    }
                    break;
                case 'tasks_changed':
                    if (!taskId && typeof refreshTaskList === 'function') refreshTaskList();
                    break;
                case 'task_deleted':
                    if (taskId && Number(msg.task_id) === Number(taskId)) {
                        stopPing();
                        if (typeof onCloudTaskDeleted === 'function') onCloudTaskDeleted();
                    } else if (!taskId && typeof refreshTaskList === 'function') {
                        refreshTaskList();
                    }
                    break;
                case 'error':
                    setSyncStatus(msg.message || '同步连接异常', 'warn');
                    break;
                default:
                    break;
            }
        };
        ws.onclose = function () {
            stopPing();
            if (socket === ws) socket = null;
            scheduleReconnect();
        };
        ws.onerror = function () { /* onclose 会负责重连 */ };
    }

    // 其它设备的增量：revision 正好接上才应用，接不上就补快照
    function applyOps(msg) {
        const from = Number(msg.from_revision) || 0;
        const to = Number(msg.revision) || 0;
        if (!from || !to) return;
        if (from <= revision) return;                 // 旧消息，已包含
        if (from > revision + 1) {                    // 中间漏了帧
            requestState();
            return;
        }
        const list = Array.isArray(msg.ops) ? msg.ops : [];
        const touched = [];
        list.forEach(function (item) {
            if (!item || typeof item.name !== 'string') return;
            if (typeof item.count === 'number') {
                serverVotes[item.name] = item.count;
                touched.push(item.name);
            } else if (typeof item.delta === 'number') {
                serverVotes[item.name] = (serverVotes[item.name] || 0) + item.delta;
                touched.push(item.name);
            }
        });
        if (typeof msg.total_votes === 'number') serverTotal = msg.total_votes;
        revision = to;
        repaintVotes(touched);
    }

    function disconnect() {
        closedByUs = true;
        stopPing();
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        flushToken += 1;
        inFlight = false;
        if (socket) {
            try { socket.onclose = null; socket.close(); } catch (e) { /* 忽略 */ }
            socket = null;
        }
        taskId = null;
        connId = null;
        outbox = [];
    }

    function resetRevision(next) {
        revision = Number(next) || 0;
        namesSignature = '';
        // 换任务时的队列与序号在 connect()/attachLocalTask() 里按新任务恢复，这里不动
    }

    // 本地任务：只维持任务上下文与待发操作，不建立云端 WebSocket / 不轮询云端
    function attachLocalTask(nextTaskId) {
        closedByUs = true;
        stopPing();
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        flushToken += 1;
        inFlight = false;
        if (socket) {
            try { socket.onclose = null; socket.close(); } catch (e) { /* 忽略 */ }
            socket = null;
        }
        const nextId = nextTaskId || null;
        const switching = nextId !== taskId;
        connId = null;
        if (switching) {
            outbox = [];
            if (nextId) {
                taskId = nextId;
                ensureDeviceId();
                loadSeq();
                loadOutbox();
                if (outbox.length) {
                    repaintVotes();
                    flush();
                }
            } else {
                taskId = null;
                seqCounter = 0;
            }
        } else {
            taskId = nextId;
        }
        setSyncStatus('本地数据（仅保存在本机）', 'ok');
    }

    return {
        api: api,
        apiBaseForImport: function (path) { return apiBase() + path; },
        listTasks: listTasks, createTask: createTask, getTask: getTask,
        renameTask: renameTask, updateTask: updateTask, deleteTask: deleteTask,
        vote: vote, resetVotes: resetVotes, setNames: setNames,
        refreshCurrent: refreshCurrent,
        connect: connect, disconnect: disconnect, attachLocalTask: attachLocalTask,
        acceptTask: acceptTask, paint: paint,
        resetRevision: resetRevision, setSyncStatus: setSyncStatus,
        flush: flush,
        get taskId() { return taskId; }
    };
})();

// 页面重新可见时补一次校准：后台标签页可能错过推送，未确认的操作也顺手重发
document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return;
    if (CloudSync.taskId) {
        CloudSync.flush();
        CloudSync.refreshCurrent(true).catch(function () {});
    } else if (typeof refreshTaskList === 'function') {
        refreshTaskList();
    }
});

// 网络恢复：立刻把积压的操作发出去，不等退避定时器
window.addEventListener('online', function () {
    if (CloudSync.taskId) CloudSync.flush();
});
