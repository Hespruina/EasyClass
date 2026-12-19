/*
 * EasyTasks 数据层（2026-12 增量同步版；桌面端按活动数据源自动路由本地/云端 API 与 WS）
 *
 * 浏览器不保存任何任务数据（名单 / 进度 / 星级），全部以 tasks.db 为准：
 *   - 拖动松手、点星时本地先生效，操作进 outbox 队列，单请求串行批量提交；
 *   - 每次提交带 `device_id + seq`，服务端按序号幂等去重：请求丢了就重发，
 *     不会重复覆盖；
 *   - WebSocket 推送的是**增量**「某人的进度/星级改成了多少」而不是整份快照，
 *     接收方按 revision 水位连续应用；接不上就发 state_request 补快照；
 *   - revision 单调递增，只接受比本地更新的快照，网络乱序不会回退。
 *
 * 显示值 = 服务器权威值 + outbox 里该姓名/字段的最新未确认值（绝对值覆盖）。
 *
 * 本机 sessionStorage 只放设备标识、序号与待发队列（按标签页隔离，
 * 刷新页面仍保留）；localStorage 只剩 UI 偏好（搜索模式 / 主题）。
 */

// ==================== 桌面端（EasyClassDesktop）环境辅助 ====================

function isDesktopApp() {
    return !!(window.ECDesktop && window.ECDesktop.isDesktop);
}

// 桌面端：本地与云端数据并存；云端不可用时仅展示本地数据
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
    return window.ECDesktop.getUnifiedLists(options || {});
}

function waitDesktopReady() {
    if (!isDesktopApp() || !window.ECDesktop.ready ||
        typeof window.ECDesktop.ready.then !== 'function') {
        return Promise.resolve(null);
    }
    return Promise.resolve(window.ECDesktop.ready).catch(function () { return null; });
}

// 桌面端云端可用性探测是否已确定（探测完成前先只走本地，避免向不可用云端发请求）
let desktopCloudStatusSettled = false;

function isDesktopCloudUsable() {
    if (!isDesktopApp()) return true;
    return desktopCloudStatusSettled && isDesktopCloudAvailable();
}

// 桌面端：等首次云端可用性探测完成（带超时兜底）。
// 返回 true 表示状态已确定；false 表示超时（调用方应先只请求本地，等状态事件再刷新）。
function waitDesktopCloudStatus() {
    if (!isDesktopApp()) return Promise.resolve(true);
    const ready = window.ECDesktop && window.ECDesktop.cloudReady;
    if (!ready || typeof ready.then !== 'function') return Promise.resolve(true);
    return Promise.race([
        Promise.resolve(ready).then(function () { return true; }),
        new Promise(function (resolve) {
            setTimeout(function () { resolve(false); }, 2500);
        })
    ]).catch(function () { return false; });
}

const CloudSync = (function () {
    'use strict';

    const HEARTBEAT_INTERVAL = 5000;   // 与后端 tasks_hub 一致
    // 断线重连节奏（与易积分 / 易排座 / 易计票 / 易点名一致）：
    // 第 1 次立刻重连，之后 1s 起翻倍封顶 2s，连续失败超 10 次则固定每 1s 试一次
    const RETRY_BURST = 10;
    const RETRY_STEP = 1000;
    const RETRY_CAP = 2000;
    const RETRY_STEADY = 1000;

    const MAX_BATCH = 25;              // 单次最多提交多少笔操作
    const MAX_OUTBOX = 500;            // 待发队列上限
    const DEVICE_KEY = 'et.device';
    const SEQ_PREFIX = 'et.seq.';
    const OUTBOX_PREFIX = 'et.outbox.';

    function apiBase() {
        const pathname = window.location.pathname;
        const dir = pathname.substring(0, pathname.lastIndexOf('/') + 1);
        return new URL(dir + '../easycore/', window.location.origin).href;
    }

    function wsUrl(taskId) {
        const base = apiBase();                       // https://host/easycore/
        const url = new URL('api/tasks/ws', base);
        url.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        if (taskId) url.searchParams.set('task_id', String(taskId));
        return url.href;
    }

    async function api(path, options) {
        // 桌面端：确保适配层就绪后再发请求（fetch 包装层会按活动数据源改写目标）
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

    // 桌面端本地项目与云端项目可能使用相同的数字 id：按活动数据源隔离本地缓存键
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
    let outbox = [];                   // [{ seq, op:'set_progress'|'set_stars', name, value }]
    let inFlight = false;
    let retryTimer = null;
    let retryDelay = 500;
    let flushToken = 0;
    let waiters = new Map();           // seq -> { resolve, reject }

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
                    return o && typeof o.seq === 'number' && typeof o.name === 'string' &&
                        (o.op === 'set_progress' || o.op === 'set_stars');
                });
            }
        } catch (e) { outbox = []; }
        const maxSeq = outbox.reduce(function (m, o) { return Math.max(m, o.seq); }, 0);
        if (seqCounter < maxSeq) seqCounter = maxSeq;
    }

    // 该姓名/字段最新一笔未确认的值（绝对值覆盖，不是累加）
    function pendingValue(name, kind) {
        for (let i = outbox.length - 1; i >= 0; i--) {
            const item = outbox[i];
            if (item.name === name && item.op === kind) return item.value;
        }
        return null;
    }

    // ---------- 服务器权威值 ----------
    let serverProgress = {};
    let serverStars = {};

    function normalizeValues(source, names, high) {
        const result = {};
        names.forEach(function (name) {
            const raw = source && source[name];
            const value = (typeof raw === 'number' && isFinite(raw)) ? Math.round(raw) : 0;
            result[name] = Math.max(0, Math.min(high, value));
        });
        return result;
    }

    function signature(state) {
        const names = (state && state.namesData) || [];
        return names.map(function (i) { return i.name; }).join('\u0001');
    }

    function setShown(name) {
        const progress = pendingValue(name, 'set_progress');
        const stars = pendingValue(name, 'set_stars');
        appState.progress[name] = progress !== null ? progress : (serverProgress[name] || 0);
        appState.stars[name] = stars !== null ? stars : (serverStars[name] || 0);
        if (typeof updateStudentCard === 'function') updateStudentCard(name);
    }

    function repaintNames(names) {
        (names && names.length ? names : Object.keys(serverProgress)).forEach(setShown);
        if (typeof renderOverview === 'function') renderOverview();
        if (currentStudentName && typeof updateStudentModal === 'function') {
            updateStudentModal();
        }
    }

    function paint(state, force) {
        const s = state || {};
        const changedNames = force || signature(s) !== namesSignature;
        namesSignature = signature(s);

        appState.namesData = Array.isArray(s.namesData) ? s.namesData : [];
        appState.groupedByLetter = s.groupedByLetter || {};
        appState.availableLetters = Array.isArray(s.availableLetters) ? s.availableLetters : [];
        appState.mode = s.mode === 'steps' || s.mode === 'once' ? s.mode : 'percent';
        appState.steps = Math.max(2, Math.min(20, Number(s.steps) || 3));

        const names = appState.namesData.map(function (item) { return item.name; });
        // 先记权威值，再用 outbox 里未确认的绝对值覆盖得到显示值
        serverProgress = normalizeValues(s.progress, names, 100);
        serverStars = normalizeValues(s.stars, names, 5);
        appState.progress = {};
        appState.stars = {};
        names.forEach(function (name) {
            const progress = pendingValue(name, 'set_progress');
            const stars = pendingValue(name, 'set_stars');
            appState.progress[name] = progress !== null ? progress : serverProgress[name];
            appState.stars[name] = stars !== null ? stars : serverStars[name];
        });

        if (changedNames && typeof renderGrid === 'function') {
            renderGrid();
        } else if (typeof refreshAllStudents === 'function') {
            refreshAllStudents();
        }
        if (typeof renderOverview === 'function') renderOverview();
        if (typeof applyTaskModeUI === 'function') applyTaskModeUI();
        if (changedNames && typeof updateLetterGrid === 'function') updateLetterGrid();
        if (changedNames && typeof updateQuickSearchGrid === 'function') updateQuickSearchGrid();
        if (currentStudentName && typeof updateStudentModal === 'function') updateStudentModal();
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
        if (typeof deviceRevision === 'number' && revision < deviceRevision) return;
        const before = outbox.length;
        outbox = outbox.filter(function (o) { return o.seq > deviceSeq; });
        if (outbox.length !== before) {
            persistOutbox();
            repaintNames();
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

    function listTasks() { return api('api/tasks'); }
    function createTask(name, names, mode, steps, listId) {
        const body = { name: name, names: names, mode: mode, steps: steps };
        // 来自云名单时一并提交 list_id：服务端会把这次任务与该名单绑定（跟随名单）
        if (listId) body.list_id = listId;
        return api('api/tasks', { method: 'POST', body: body });
    }
    function getTask(id) { return api('api/tasks/' + id); }
    function updateTask(id, payload) {
        const body = Object.assign({}, payload || {});
        // 带上自己的 WS 连接 id：服务端广播跳过本机，彻底不回声
        if (connId) body.conn_id = connId;
        return api('api/tasks/' + id, { method: 'PUT', body: body });
    }
    function renameTask(id, name) {
        return updateTask(id, { name: name });
    }
    function deleteTask(id) { return api('api/tasks/' + id, { method: 'DELETE' }); }

    function enqueue(operation, name, value) {
        if (!taskId) return Promise.reject(new Error('当前没有打开的任务'));
        if (outbox.length >= MAX_OUTBOX) {
            outbox = [];
            persistOutbox();
            if (typeof showCustomAlert === 'function') {
                showCustomAlert('离线操作过多，已以云端数据重新对齐');
            }
            refreshCurrent(true).catch(function () {});
            return Promise.reject(new Error('离线操作过多'));
        }
        const seq = nextSeq();
        outbox.push({ seq: seq, op: operation, name: name, value: value });
        persistOutbox();
        const promise = new Promise(function (resolve, reject) {
            waiters.set(seq, { resolve: resolve, reject: reject });
        });
        flush();
        return promise;
    }

    function settleWaiters(batch, error) {
        batch.forEach(function (item) {
            const waiter = waiters.get(item.seq);
            if (!waiter) return;
            waiters.delete(item.seq);
            if (error) waiter.reject(error);
            else waiter.resolve();
        });
    }

    // 本地先乐观更新，随后由响应与广播校准。
    function setProgress(name, value) {
        if (!taskId) return Promise.reject(new Error('当前没有打开的任务'));
        const progress = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
        appState.progress[name] = progress;
        return enqueue('set_progress', name, progress);
    }

    function setStars(name, value) {
        if (!taskId) return Promise.reject(new Error('当前没有打开的任务'));
        const stars = Math.max(0, Math.min(5, Math.round(Number(value) || 0)));
        appState.stars[name] = stars;
        return enqueue('set_stars', name, stars);
    }

    // reset / set_names 是绝对操作：覆盖掉在途操作，单笔提交
    async function absoluteOp(operation, extra, seq) {
        if (!taskId) throw new Error('当前没有打开的任务');
        const body = Object.assign({ op: operation }, extra || {});
        body.seq = seq;
        body.device_id = ensureDeviceId();
        if (connId) body.conn_id = connId;
        const data = await api('api/tasks/' + taskId + '/ops',
                               { method: 'POST', body: body });
        if (data && data.task) {
            acceptTask(data.task, false);
        } else if (data && typeof data.revision === 'number' && data.revision > revision) {
            revision = data.revision;
        }
        outbox = outbox.filter(function (o) { return o.seq > seq; });
        persistOutbox();
        repaintNames();
        return data ? data.task : null;
    }

    function reset() {
        if (!taskId) return Promise.resolve();
        outbox = [];               // 清空是绝对操作，未确认的改动一并作废
        persistOutbox();
        const seq = nextSeq();
        return absoluteOp('reset', null, seq).catch(function (e) {
            if (typeof showCustomAlert === 'function') {
                showCustomAlert('保存失败：' + (e && e.message ? e.message : '网络异常'));
            }
            outbox = [];
            persistOutbox();
            return refreshCurrent(true).catch(function () {});
        });
    }

    function setNames(names) {
        if (!taskId) return Promise.reject(new Error('当前没有打开的任务'));
        outbox = [];               // 改名单后未确认的改动不再有意义
        persistOutbox();
        const seq = nextSeq();
        return absoluteOp('set_names', { names: names }, seq).catch(function (e) {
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
            ops: batch.map(function (o) {
                return { seq: o.seq, op: o.op, name: o.name, value: o.value };
            }),
            device_id: ensureDeviceId()
        };
        if (connId) body.conn_id = connId;

        api('api/tasks/' + taskId + '/ops', { method: 'POST', body: body })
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
                    settleWaiters(batch, e);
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
        outbox = outbox.filter(function (o) { return !sent[o.seq]; });
        persistOutbox();
        settleWaiters(batch, null);

        const acks = Array.isArray(data.ops) ? data.ops : [];
        const from = Number(data.from_revision) || 0;
        const to = Number(data.revision) || 0;

        if (data.task) {
            // reset / set_names：整份快照是权威
            acceptTask(data.task, false);
            repaintNames();
            return;
        }

        const touched = [];
        function absorb(ack) {
            if (!ack || typeof ack.name !== 'string') return;
            if (ack.op === 'set_progress' && typeof ack.value === 'number') {
                serverProgress[ack.name] = ack.value;
                touched.push(ack.name);
            } else if (ack.op === 'set_stars' && typeof ack.value === 'number') {
                serverStars[ack.name] = ack.value;
                touched.push(ack.name);
            }
        }

        if (from && from === revision + 1) {
            acks.forEach(function (ack) { if (!ack.duplicate) absorb(ack); });
            revision = to;
            repaintNames(touched);
        } else if (!from) {
            // 整批都是重发：值早已落库，用回执里的当前值校准显示
            if (to === revision) {
                acks.forEach(absorb);
                repaintNames(touched);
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
                    repaintNames();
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
                    // 记下本机连接 id：操作带给服务端，广播据此跳过本机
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
                case 'tasks_changed':
                    if (!taskId && typeof scheduleTaskListRefresh === 'function') {
                        scheduleTaskListRefresh();
                    }
                    break;
                case 'task_deleted':
                    if (taskId && Number(msg.task_id) === Number(taskId)) {
                        stopPing();
                        if (typeof onCloudTaskDeleted === 'function') onCloudTaskDeleted();
                    } else if (!taskId && typeof scheduleTaskListRefresh === 'function') {
                        scheduleTaskListRefresh();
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
        const touched = [];
        (Array.isArray(msg.ops) ? msg.ops : []).forEach(function (item) {
            if (!item || typeof item.name !== 'string') return;
            if (item.op === 'set_progress' && typeof item.value === 'number') {
                serverProgress[item.name] = item.value;
                touched.push(item.name);
            } else if (item.op === 'set_stars' && typeof item.value === 'number') {
                serverStars[item.name] = item.value;
                touched.push(item.name);
            }
        });
        revision = to;
        repaintNames(touched);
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
        // 换任务时的队列与序号在 connect() 里按新任务恢复，这里不动
    }

    return {
        api: api,
        apiBaseForImport: function (path) { return apiBase() + path; },
        listTasks: listTasks, createTask: createTask, getTask: getTask,
        renameTask: renameTask, updateTask: updateTask, deleteTask: deleteTask,
        setProgress: setProgress, setStars: setStars, reset: reset, setNames: setNames,
        refreshCurrent: refreshCurrent,
        connect: connect, disconnect: disconnect,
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
    } else if (typeof scheduleTaskListRefresh === 'function') {
        scheduleTaskListRefresh();
    }
});

// 网络恢复：立刻把积压的操作发出去，不等退避定时器
window.addEventListener('online', function () {
    if (CloudSync.taskId) CloudSync.flush();
});
