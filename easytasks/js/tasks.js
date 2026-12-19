/*
 * EasyTasks 多任务：任务列表 / 新建 / 编辑信息 / 导出 / 删除 / 进入任务
 *
 * 进入页面看到的就是任务列表（桌面端同时展示本地与云端任务，云端不可用时仅本地）。
 * 本文件负责 UI 与来源路由，网络与实时同步在 cloud.js。
 */
let taskListCache = [];
let taskListOverviewData = { tasks: [], summary: {}, fastest: [], slowest: [] };
let createTaskSource = 'manual';   // 'manual' | 'cloud'（cloud 表示从名单选择）
// 桌面端：新建任务保存到哪个数据源（'local' | 'cloud'）；非桌面端固定 cloud
let createTaskTargetSource = 'cloud';
// 新建时若名单来自名单列表，记下它的 {source,id}：建任务时解析绑定后一起提交
let createTaskListEntry = null;
// 非桌面端旧流程：名单 id
let createTaskListId = null;
let editTaskSource = 'cloud';
let currentTaskName = '';
let currentTaskSource = null;
let taskListRefreshTimer = null;
let bootstrapInProgress = false;
let pendingCloudStatusRefresh = false;

function sourceDisplayName(source) {
    return source === 'local' ? '本地' : '云端';
}

function taskSourceOf(task) {
    return task && task.source === 'local' ? 'local' : 'cloud';
}

function syncTaskSourceParam(url, id, source) {
    if (id) {
        url.searchParams.set('task_id', id);
        if (isDesktopApp()) {
            url.searchParams.set('source', source === 'local' ? 'local' : 'cloud');
        } else {
            url.searchParams.delete('source');
        }
    } else {
        url.searchParams.delete('task_id');
        url.searchParams.delete('source');
    }
}

// 桌面端：列表页 WS 使用云端（可用时）或本地数据源
function setListActiveSource() {
    if (!isDesktopApp() || !window.ECDesktop ||
        typeof window.ECDesktop.setActiveSource !== 'function') return;
    window.ECDesktop.setActiveSource(isDesktopCloudUsable() ? 'cloud' : 'local');
}

function parseListBindingValue(value) {
    if (!value) return null;
    const text = String(value);
    const idx = text.indexOf(':');
    if (idx <= 0) return null;
    const source = text.slice(0, idx);
    if (source !== 'local' && source !== 'cloud') return null;
    const rawId = text.slice(idx + 1);
    if (!rawId) return null;
    const num = parseInt(rawId, 10);
    const id = (!isNaN(num) && String(num) === rawId) ? num : rawId;
    return { source: source, id: id };
}

function encodeListBindingValue(entry) {
    if (!entry || entry.id == null) return '';
    return (entry.source === 'local' ? 'local' : 'cloud') + ':' + entry.id;
}

function getCreateTargetSource() {
    if (!isDesktopApp()) return 'cloud';
    if (createTaskTargetSource === 'cloud' && !isDesktopCloudUsable()) return 'local';
    return createTaskTargetSource === 'local' ? 'local' : 'cloud';
}

function pad2(n) { return String(n).padStart(2, '0'); }

function formatTaskTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
           ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function defaultTaskName() {
    const now = new Date();
    const label = (now.getMonth() + 1) + '月' + now.getDate() + '日';
    const sameDay = taskListCache.filter(function (t) {
        const d = new Date(t.created_at);
        return !isNaN(d.getTime()) && d.getFullYear() === now.getFullYear() &&
               d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    }).length;
    return label + ' 任务' + (sameDay + 1);
}

// ==================== 任务列表 ====================

async function bootstrapTasks() {
    bootstrapInProgress = true;
    try {
        // 桌面端：等待适配层与云端可用性状态就绪，再选择列表 WS 的活动数据源
        if (typeof waitDesktopReady === 'function') await waitDesktopReady();
        if (isDesktopApp() && typeof waitDesktopCloudStatus === 'function') {
            desktopCloudStatusSettled = await waitDesktopCloudStatus();
        } else {
            desktopCloudStatusSettled = true;
        }
        if (isDesktopApp()) {
            if (typeof syncCreateTargetUI === 'function') syncCreateTargetUI();
            if (typeof updateCreateListHint === 'function') updateCreateListHint();
            if (typeof applyDesktopUI === 'function') applyDesktopUI();
        }
        setListActiveSource();
        // 第一个云端请求必须单独先跑完：/api/tasks 会在无会话时开游客账号
        // 并下发 Cookie。等它回来再发其它请求，避免并发各建一个游客导致数据错号。
        await refreshTaskList();
        setListActiveSource();
        // 桌面端云端不可用时 fetchUserInfo 内部会直接降级，不发云端请求
        if (typeof fetchUserInfo === 'function') fetchUserInfo();
        CloudSync.connect(null);        // 任务列表页订阅「任务变化」
    } finally {
        bootstrapInProgress = false;
        if (pendingCloudStatusRefresh) {
            pendingCloudStatusRefresh = false;
            handleDesktopCloudStatusChange();
        }
    }
}

function mergeTaskOverviewData(localRes, cloudRes, mergedTasks) {
    const datas = [];
    if (localRes && localRes.ok && localRes.data) datas.push(localRes.data);
    if (cloudRes && cloudRes.ok && cloudRes.data) datas.push(cloudRes.data);
    if (datas.length === 1) {
        return Object.assign({}, datas[0], { tasks: mergedTasks });
    }
    if (datas.length === 0) {
        return { tasks: mergedTasks, summary: {}, fastest: [], slowest: [] };
    }
    const summary = {
        task_count: mergedTasks.length,
        fully_completed_tasks: 0,
        students_all_completed: 0,
        students_none: 0
    };
    let fast = [];
    let slow = [];
    datas.forEach(function (d) {
        const s = d.summary || {};
        summary.fully_completed_tasks += Number(s.fully_completed_tasks) || 0;
        summary.students_all_completed += Number(s.students_all_completed) || 0;
        summary.students_none += Number(s.students_none) || 0;
        if (Array.isArray(d.fastest)) fast = fast.concat(d.fastest);
        if (Array.isArray(d.slowest)) slow = slow.concat(d.slowest);
    });
    fast.sort(function (a, b) { return (Number(b.progress) || 0) - (Number(a.progress) || 0); });
    slow.sort(function (a, b) { return (Number(a.progress) || 0) - (Number(b.progress) || 0); });
    return { tasks: mergedTasks, summary: summary, fastest: fast.slice(0, 5), slowest: slow.slice(0, 5) };
}

async function refreshTaskList() {
    const empty = document.getElementById('taskEmpty');
    const error = document.getElementById('taskListError');
    try {
        if (isDesktopApp() && typeof desktopFetchSourceJson === 'function') {
            await waitDesktopReady();
            const cloudAllowed = desktopCloudStatusSettled && isDesktopCloudAvailable();
            const cloudTask = cloudAllowed
                ? desktopFetchSourceJson('cloud', 'tasks')
                : Promise.resolve({ ok: false, status: 0, data: {}, error: '', source: 'cloud', skipped: true });
            const localTask = desktopFetchSourceJson('local', 'tasks');
            const results = await Promise.all([localTask, cloudTask]);
            const localRes = results[0] || { ok: false, status: 0, data: {}, error: '本地数据不可用', source: 'local' };
            const cloudRes = results[1] || { ok: false, status: 0, data: {}, error: '', source: 'cloud' };
            const localTasks = localRes.ok && Array.isArray(localRes.data.tasks)
                ? localRes.data.tasks.map(function (t) { return Object.assign({}, t, { source: 'local' }); })
                : [];
            const cloudTasks = cloudRes.ok && Array.isArray(cloudRes.data.tasks)
                ? cloudRes.data.tasks.map(function (t) { return Object.assign({}, t, { source: 'cloud' }); })
                : [];
            if (!localRes.ok && !cloudRes.ok) {
                throw new Error(localRes.error || cloudRes.error || '加载失败');
            }
            taskListCache = localTasks.concat(cloudTasks);
            taskListOverviewData = mergeTaskOverviewData(localRes, cloudRes, taskListCache);
            error.classList.add('hidden');
            renderTaskOverview(taskListOverviewData);
            renderTaskList(taskListCache);
            return;
        }
        // 非桌面端（云 Web）：保持原云端行为
        const data = await CloudSync.listTasks();
        taskListCache = Array.isArray(data.tasks)
            ? data.tasks.map(function (t) { return Object.assign({}, t, { source: 'cloud' }); })
            : [];
        taskListOverviewData = data;
        error.classList.add('hidden');
        renderTaskOverview(taskListOverviewData);
        renderTaskList(taskListCache);
    } catch (e) {
        empty.classList.add('hidden');
        const text = document.getElementById('taskListErrorText');
        if (text) text.textContent = '加载失败：' + e.message;
        error.classList.remove('hidden');
    }
}

// 任务列表页收到 WS 通知后防抖刷新：一次操作可能同时触发多条消息
function scheduleTaskListRefresh() {
    if (currentTaskId) return;
    if (taskListRefreshTimer) clearTimeout(taskListRefreshTimer);
    taskListRefreshTimer = setTimeout(function () {
        taskListRefreshTimer = null;
        refreshTaskList();
    }, 200);
}

function renderTaskOverview(data) {
    const el = document.getElementById('taskOverview');
    if (!el) return;
    const summary = data.summary || {};
    if (!data.tasks || data.tasks.length === 0) {
        el.classList.add('hidden');
        el.innerHTML = '';
        return;
    }
    el.classList.remove('hidden');

    const stats = [
        { value: summary.task_count || 0, label: '任务总量', kind: 'total' },
        { value: summary.fully_completed_tasks || 0, label: '全部完成任务数', kind: 'done' },
        { value: summary.students_all_completed || 0, label: '完成所有任务学生数', kind: 'doing' },
        { value: summary.students_none || 0, label: '未完成任何任务学生数', kind: 'todo' }
    ];
    let statsHtml = '<div class="task-stats-grid">';
    stats.forEach(function (item) {
        statsHtml += '<div class="task-stat-card task-stat-' + item.kind + '">' +
                     '<b class="task-stat-value">' + item.value + '</b>' +
                     '<span class="task-stat-label">' + item.label + '</span>' +
                     '</div>';
    });
    statsHtml += '</div>';

    el.innerHTML = statsHtml +
        '<div class="task-top5-grid">' +
        renderTop5('进度最快 Top5', data.fastest, 'fast') +
        renderTop5('进度最慢 Top5', data.slowest, 'slow') +
        '</div>';
}

function renderTop5(title, list, kind) {
    let html = '<div class="task-top5-card ' + (kind === 'fast' ? 'is-fast' : 'is-slow') + '">' +
               '<h3 class="task-top5-title">' + title + '</h3>';
    if (!Array.isArray(list) || list.length === 0) {
        html += '<div class="task-top5-empty">暂无数据</div></div>';
        return html;
    }
    list.forEach(function (item, index) {
        html += '<div class="task-top5-row">' +
                '<span class="task-top5-rank">' + (index + 1) + '</span>' +
                '<span class="task-top5-name">' + escapeHtml(item.name) + '</span>' +
                '<span class="task-top5-progress">' + (Number(item.progress) || 0) + '%</span>' +
                '</div>';
    });
    html += '</div>';
    return html;
}

function renderTaskList(tasks) {
    const list = document.getElementById('taskList');
    const empty = document.getElementById('taskEmpty');
    list.innerHTML = '';
    const visibleTasks = Array.isArray(tasks) ? tasks : [];
    if (visibleTasks.length === 0) {
        empty.classList.remove('hidden');
        return;
    }
    empty.classList.add('hidden');

    const desktop = isDesktopApp();
    visibleTasks.forEach(function (task, index) {
        const taskSource = task.source === 'local' ? 'local' : 'cloud';
        const card = document.createElement('div');
        card.className = 'task-card';
        card.dataset.id = task.id;
        card.dataset.source = taskSource;
        card.style.animationDelay = Math.min(index, 8) * 0.04 + 's';

        const main = document.createElement('div');
        main.className = 'task-card-main';

        const nameRow = document.createElement('div');
        nameRow.className = 'task-card-name-row';
        if (desktop) {
            if (window.ECDesktop && typeof window.ECDesktop.sourceBadgeHtml === 'function') {
                const badgeWrap = document.createElement('span');
                badgeWrap.innerHTML = window.ECDesktop.sourceBadgeHtml(taskSource);
                if (badgeWrap.firstChild) nameRow.appendChild(badgeWrap.firstChild);
            } else {
                const badge = document.createElement('span');
                badge.className = 'ec-source-badge ec-source-' + taskSource;
                badge.textContent = sourceDisplayName(taskSource);
                nameRow.appendChild(badge);
            }
        }
        const name = document.createElement('div');
        name.className = 'task-card-name';
        name.textContent = task.name || '未命名任务';
        nameRow.appendChild(name);

        const meta = document.createElement('div');
        meta.className = 'task-card-meta';
        const people = document.createElement('span');
        people.className = 'task-people';
        people.textContent = (Number(task.item_count) || 0) + ' 人';
        const completed = document.createElement('span');
        completed.className = 'task-completed';
        completed.textContent = '已完成 ' + (Number(task.completed_count) || 0) + '/' +
                                (Number(task.item_count) || 0) + ' 人';
        const percent = document.createElement('span');
        percent.className = 'task-percent';
        percent.textContent = '平均进度 ' + (Number(task.progress_percent) || 0) + '%';
        meta.appendChild(people);
        meta.appendChild(completed);
        meta.appendChild(percent);

        const times = document.createElement('div');
        times.className = 'task-card-times';
        times.textContent = '创建 ' + formatTaskTime(task.created_at) +
                            ' · 修改 ' + formatTaskTime(task.updated_at);

        const progress = document.createElement('div');
        progress.className = 'task-card-progress';
        const progressPercent = Math.max(0, Math.min(100, Number(task.progress_percent) || 0));
        progress.innerHTML =
            '<div class="task-card-progress-head"><span>全体完成进度</span>' +
            '<b>' + progressPercent + '%</b></div>' +
            '<div class="task-card-progress-track"><i style="width:' +
            progressPercent + '%"></i></div>';

        main.appendChild(nameRow);
        main.appendChild(meta);
        main.appendChild(times);
        main.appendChild(progress);

        const actions = document.createElement('div');
        actions.className = 'task-card-actions';
        [['edit', '编辑信息'], ['export', '导出结果'], ['delete', '删除']].forEach(function (pair) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'task-action-btn' + (pair[0] === 'delete' ? ' is-danger' : '');
            btn.dataset.act = pair[0];
            btn.textContent = pair[1];
            btn.addEventListener('click', function (ev) {
                ev.stopPropagation();
                if (pair[0] === 'edit') openEditTaskModal(task);
                else if (pair[0] === 'export') exportTask(task.id, task.name, taskSource);
                else deleteTaskFromList(task);
            });
            actions.appendChild(btn);
        });

        card.appendChild(main);
        card.appendChild(actions);
        card.addEventListener('click', function () { enterTask(task.id, taskSource); });
        list.appendChild(card);
    });
}

// ==================== 完成方式 ====================

// 刷新某个弹窗（create / edit）的完成方式 UI；keepInput = 正在手动输入时不回写输入框
function setTaskModeUI(prefix, mode, steps, keepInput) {
    const tabs = document.getElementById(prefix + 'ModeTabs');
    if (!tabs) return;
    const safeMode = mode === 'steps' || mode === 'once' ? mode : 'percent';
    const value = Math.max(2, Math.min(20, Number(steps) || 3));
    const quick = tabs.querySelectorAll('.task-mode-tab');
    Array.prototype.forEach.call(quick, function (btn) {
        btn.classList.toggle('active', btn.dataset.mode === safeMode);
    });
    tabs.dataset.mode = safeMode;
    const row = document.getElementById(prefix + 'StepsRow');
    if (row) {
        row.classList.toggle('hidden', safeMode !== 'steps');
        const input = document.getElementById(prefix + 'StepsInput');
        if (input && !keepInput) input.value = String(value);
        Array.prototype.forEach.call(row.querySelectorAll('.task-step-quick'), function (btn) {
            btn.classList.toggle('active', Number(btn.dataset.steps) === value);
        });
    }
}

// 读取某个弹窗当前选择的完成方式
function getTaskMode(prefix) {
    const tabs = document.getElementById(prefix + 'ModeTabs');
    const active = tabs ? tabs.querySelector('.task-mode-tab.active') : null;
    const input = document.getElementById(prefix + 'StepsInput');
    const picked = (tabs && tabs.dataset.mode) || (active ? active.dataset.mode : 'percent');
    return {
        mode: picked === 'steps' || picked === 'once' ? picked : 'percent',
        steps: Math.max(2, Math.min(20, Number(input && input.value) || 3))
    };
}

// 绑定完成方式切换按钮
function bindTaskModeControls(prefix) {
    const tabs = document.getElementById(prefix + 'ModeTabs');
    if (!tabs) return;
    Array.prototype.forEach.call(tabs.querySelectorAll('.task-mode-tab'), function (btn) {
        btn.addEventListener('click', function () {
            setTaskModeUI(prefix, btn.dataset.mode, getTaskMode(prefix).steps);
        });
    });
    const row = document.getElementById(prefix + 'StepsRow');
    if (!row) return;
    Array.prototype.forEach.call(row.querySelectorAll('.task-step-quick'), function (btn) {
        btn.addEventListener('click', function () {
            setTaskModeUI(prefix, 'steps', Number(btn.dataset.steps));
        });
    });
    const input = document.getElementById(prefix + 'StepsInput');
    if (input) {
        input.addEventListener('input', function () {
            setTaskModeUI(prefix, 'steps', input.value, true);
        });
        input.addEventListener('blur', function () {
            setTaskModeUI(prefix, 'steps', input.value);
        });
    }
}

// ==================== 新建任务 ====================

// 桌面端：刷新「保存到」选择 UI（非桌面端整个分组隐藏）
function syncCreateTargetUI() {
    const group = document.getElementById('createTargetSourceGroup');
    if (!group) return;
    if (!isDesktopApp()) {
        group.classList.add('hidden');
        createTaskTargetSource = 'cloud';
        return;
    }
    group.classList.remove('hidden');
    const cloudOk = isDesktopCloudUsable();
    if (!cloudOk) createTaskTargetSource = 'local';
    if (createTaskTargetSource !== 'local') createTaskTargetSource = 'cloud';
    const cloudBtn = document.getElementById('createTargetCloud');
    const localBtn = document.getElementById('createTargetLocal');
    if (cloudBtn) {
        cloudBtn.disabled = !cloudOk;
        cloudBtn.classList.toggle('active', createTaskTargetSource === 'cloud');
        cloudBtn.title = cloudOk ? '' : '云端暂不可用';
    }
    if (localBtn) {
        localBtn.disabled = false;
        localBtn.classList.toggle('active', createTaskTargetSource === 'local');
    }
    const hint = document.getElementById('createTargetSourceHint');
    if (hint) {
        hint.textContent = cloudOk
            ? '云端任务多设备同步；本地任务保存在本机。'
            : '云端暂不可用，将保存到本地。';
    }
}

function updateCreateListHint() {
    if (!isDesktopApp()) return;
    const hint = document.getElementById('createCloudHint');
    if (!hint) return;
    const target = getCreateTargetSource();
    hint.textContent = target === 'cloud'
        ? '仅显示云名单。任务将保存到云端，并跟随所选云名单变化。'
        : '可选择本地名单或云名单（云名单会先复制为本地名单快照）；任务将保存到本机。';
}

function setCreateTargetSource(source) {
    if (!isDesktopApp()) return;
    if (source === 'cloud' && !isDesktopCloudUsable()) source = 'local';
    createTaskTargetSource = source === 'local' ? 'local' : 'cloud';
    createTaskListEntry = null;
    createTaskListId = null;
    syncCreateTargetUI();
    updateCreateListHint();
    if (createTaskSource === 'cloud' && document.getElementById('createTaskModal').classList.contains('show')) {
        loadCloudListsForCreate().catch(function () {});
    }
}

function openCreateTaskModal(prefillNames) {
    const nameEl = document.getElementById('createTaskName');
    nameEl.value = '';
    nameEl.placeholder = defaultTaskName();
    createTaskListId = null;
    createTaskListEntry = null;
    createTaskTargetSource = 'cloud';
    const hadPrefill = Array.isArray(prefillNames) && prefillNames.length > 0;
    document.getElementById('createTaskNames').value =
        hadPrefill ? prefillNames.join('\n') : '';
    setTaskModeUI('create', 'percent', 3);
    switchCreateSource('manual');
    syncCreateTargetUI();
    updateCreateListHint();
    loadCloudListsForCreate().then(function () {
        // 未预填名单且用户未切换来源时，有激活的本地名单就直接选中（仅本地保存目标）
        if (hadPrefill || !isDesktopApp()) return;
        if (getCreateTargetSource() !== 'local') return;
        if (createTaskSource !== 'manual') return;
        if (!document.getElementById('createTaskModal').classList.contains('show')) return;
        const textarea = document.getElementById('createTaskNames');
        if (textarea && textarea.value.trim()) return;
        const select = document.getElementById('createTaskCloudList');
        if (select && select.value) switchCreateSource('cloud');
    }).catch(function () { /* 下拉加载失败不影响手动输入 */ });
    document.getElementById('createTaskModal').classList.add('show');
}

function closeCreateTaskModal() {
    const modal = document.getElementById('createTaskModal');
    modal.classList.add('hiding');
    setTimeout(function () {
        modal.classList.remove('show');
        modal.classList.remove('hiding');
    }, 300);
}

function switchCreateSource(mode) {
    createTaskSource = mode;
    const manualBtn = document.getElementById('createSourceManual');
    const cloudBtn = document.getElementById('createSourceCloud');
    manualBtn.classList.toggle('active', mode === 'manual');
    cloudBtn.classList.toggle('active', mode === 'cloud');
    document.getElementById('createManualArea').classList.toggle('hidden', mode !== 'manual');
    document.getElementById('createCloudArea').classList.toggle('hidden', mode !== 'cloud');
    updateCreateListHint();
}

// 填充「选择名单」下拉（新建 / 编辑共用）。
// 桌面端：使用统一名单接口，按目标任务来源过滤并带来源后缀（value 编码为 source:id）；
// 非桌面端：保持原云端名单接口与行为不变。
async function loadListOptions(select, options) {
    const opts = options || {};
    const desktop = isDesktopApp();
    const forSource = opts.forSource === 'local' ? 'local' : 'cloud';
    select.innerHTML = '';
    select.dataset.loaded = '0';
    const loading = document.createElement('option');
    loading.value = '';
    loading.textContent = '加载中…';
    select.appendChild(loading);
    try {
        let entries;
        if (desktop) {
            let unified = [];
            if (forSource === 'cloud' && !isDesktopCloudUsable()) {
                unified = [];
            } else {
                const reqOpts = { forSource: forSource };
                if (forSource === 'local' && !isDesktopCloudUsable()) {
                    reqOpts.includeCloudForLocal = false;
                }
                unified = (await desktopGetUnifiedLists(reqOpts)) || [];
            }
            entries = unified.map(function (l) {
                return {
                    source: l.source === 'local' ? 'local' : 'cloud',
                    id: l.id,
                    name: l.name || '',
                    count: Number(l.item_count != null ? l.item_count : l.count) || 0
                };
            });
            // 云端任务不得出现本地名单选项
            if (forSource === 'cloud') {
                entries = entries.filter(function (l) { return l.source === 'cloud'; });
            }
        } else {
            const data = await CloudSync.api('api/cloud-lists/list');
            const lists = Array.isArray(data.lists) ? data.lists : [];
            entries = lists.map(function (l) {
                return {
                    source: 'cloud',
                    id: l.list_id,
                    name: l.name || '',
                    count: Number(l.item_count) || 0
                };
            });
        }
        select.innerHTML = '';
        if (entries.length === 0) {
            const opt = document.createElement('option');
            opt.value = '';
            if (opts.allowUnbound) {
                opt.textContent = desktop ? '暂无名单（不绑定）' : '暂无云名单（不绑定）';
            } else {
                opt.textContent = opts.emptyText ||
                    (desktop
                        ? (forSource === 'cloud' ? '暂无云名单，请先到控制台创建' : '暂无名单，可点击下方「管理本地名单」创建')
                        : '暂无云名单，请先到控制台创建');
            }
            select.appendChild(opt);
            select.dataset.loaded = '1';
            return entries;
        }
        if (opts.allowUnbound) {
            const none = document.createElement('option');
            none.value = '';
            none.textContent = opts.unboundLabel || '不绑定名单（仅保存当前名单快照）';
            select.appendChild(none);
        } else {
            const placeholder = document.createElement('option');
            placeholder.value = '';
            placeholder.textContent = opts.placeholder ||
                (desktop
                    ? (forSource === 'cloud' ? '请选择一份云名单' : '请选择一份名单')
                    : '请选择一份云名单');
            select.appendChild(placeholder);
        }
        entries.forEach(function (l) {
            const opt = document.createElement('option');
            opt.value = desktop ? encodeListBindingValue(l) : String(l.id);
            opt.textContent = desktop
                ? l.name + '（' + l.count + ' 人 · ' + sourceDisplayName(l.source) + '）'
                : l.name + '（' + l.count + ' 人）';
            select.appendChild(opt);
        });
        select.dataset.loaded = '1';
        if (opts.currentValue !== undefined && opts.currentValue !== null &&
            String(opts.currentValue) !== '') {
            select.value = String(opts.currentValue);
        }
        // 桌面端：当前未选名单时默认应用激活的本地名单（仅本地保存目标/本地任务）
        if (desktop && !select.value && opts.applyActiveLocal && forSource !== 'cloud' &&
            window.ECDesktop && typeof window.ECDesktop.getActiveLocalList === 'function') {
            try {
                const active = await window.ECDesktop.getActiveLocalList();
                if (active && active.id != null) {
                    const val = encodeListBindingValue({ source: 'local', id: active.id });
                    const exists = Array.prototype.some.call(select.options, function (o) {
                        return o.value === val;
                    });
                    if (exists) select.value = val;
                }
            } catch (e) { /* 激活名单读取失败不影响手动选择 */ }
        }
        return entries;
    } catch (e) {
        select.innerHTML = '';
        const opt = document.createElement('option');
        opt.value = '';
        if (opts.allowUnbound) {
            opt.textContent = '名单加载失败（保存时不修改绑定）';
        } else {
            opt.textContent = (desktop
                ? (forSource === 'cloud' ? '云名单加载失败：' : '名单加载失败：')
                : '云名单加载失败：') + e.message;
        }
        select.appendChild(opt);
        select.dataset.loaded = '0';
        return [];
    }
}

function loadCloudListsForCreate() {
    const select = document.getElementById('createTaskCloudList');
    if (!select) return Promise.resolve([]);
    if (isDesktopApp()) {
        const target = getCreateTargetSource();
        updateCreateListHint();
        return loadListOptions(select, {
            forSource: target,
            placeholder: target === 'cloud' ? '请选择一份云名单' : '请选择一份名单',
            emptyText: target === 'cloud'
                ? '暂无云名单，请先到控制台创建'
                : '暂无名单，可点击下方「管理本地名单」创建',
            applyActiveLocal: true
        });
    }
    return loadListOptions(select, {
        placeholder: '请选择一份云名单',
        emptyText: '暂无云名单，请先到控制台创建',
        applyActiveLocal: true
    });
}

let editListsLoadToken = 0;

// 编辑任务弹窗的名单绑定下拉：默认选中当前绑定的名单（task.list_id）
async function loadListsForEdit(currentListId, itemSource) {
    const select = document.getElementById('editTaskList');
    if (!select) return;
    const desktop = isDesktopApp();
    const source = itemSource === 'local' ? 'local' : 'cloud';
    const orig = currentListId != null ? String(currentListId) : '';
    const origValue = (desktop && orig)
        ? encodeListBindingValue({ source: source, id: orig })
        : orig;
    select.dataset.originalListId = orig;
    select.dataset.originalListValue = origValue;
    select.dataset.loaded = '0';
    const token = ++editListsLoadToken;
    await loadListOptions(select, {
        allowUnbound: true,
        unboundLabel: '不绑定名单（仅保存当前名单快照）',
        forSource: source,
        currentValue: origValue,
        applyActiveLocal: false
    });
    if (token !== editListsLoadToken) return;
    if (select.dataset.loaded !== '1') return;
    if (orig && select.value !== origValue) {
        const opt = document.createElement('option');
        opt.value = origValue;
        opt.textContent = '当前绑定名单（#' + orig + '）';
        select.appendChild(opt);
        select.value = origValue;
    }
}

// 异步按钮加载态：保留原内容，显示转圈，完成后还原
function setButtonBusy(btn, busy, busyText) {
    if (!btn) return;
    if (busy) {
        if (btn.dataset.idleHtml === undefined) btn.dataset.idleHtml = btn.innerHTML;
        btn.disabled = true;
        btn.classList.add('is-busy');
        btn.innerHTML = '<span class="btn-spinner"></span>' + (busyText || '处理中…');
    } else if (btn.dataset.idleHtml !== undefined) {
        btn.disabled = false;
        btn.classList.remove('is-busy');
        btn.innerHTML = btn.dataset.idleHtml;
        delete btn.dataset.idleHtml;
    }
}

async function createTaskFromNames(names) {
    const btn = document.getElementById('confirmCreateTaskBtn');
    const nameEl = document.getElementById('createTaskName');
    const name = (nameEl.value || '').trim() || defaultTaskName();
    if (!Array.isArray(names) || names.length === 0) {
        showCustomAlert('请至少输入一个姓名');
        return;
    }
    const modeInfo = getTaskMode('create');
    const desktop = isDesktopApp();
    const targetSource = desktop ? getCreateTargetSource() : 'cloud';
    setButtonBusy(btn, true, '创建中…');
    try {
        let data;
        if (desktop) {
            let listId = null;
            if (createTaskListEntry) {
                if (window.ECDesktop && typeof window.ECDesktop.resolveListBinding === 'function') {
                    listId = await window.ECDesktop.resolveListBinding(targetSource, createTaskListEntry);
                } else {
                    listId = createTaskListEntry.source === targetSource ? createTaskListEntry.id : null;
                }
            }
            const body = { name: name, names: names, mode: modeInfo.mode, steps: modeInfo.steps };
            if (listId) body.list_id = listId;
            const res = await desktopFetchSourceJson(targetSource, 'tasks', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
            if (!res || !res.ok) throw new Error((res && res.error) || '创建失败');
            data = res.data || {};
        } else {
            data = await CloudSync.createTask(name, names, modeInfo.mode, modeInfo.steps,
                createTaskListId);
        }
        createTaskListId = null;
        createTaskListEntry = null;
        closeCreateTaskModal();
        await refreshTaskList();
        const id = data.task && data.task.id;
        if (isDesktopApp()) {
            // 桌面端并存模型：新建后留在合并列表，由用户手动打开
            showCustomAlert('任务「' + escapeHtml(name) + '」已创建，可在列表中打开。', '创建成功');
        } else {
            showCustomConfirm(
                '任务「' + escapeHtml(name) + '」已创建。<br><br>是否立即进入？',
                function (ok) { if (ok && id) enterTask(id, targetSource); },
                '创建成功');
        }
    } catch (e) {
        showCustomAlert('创建失败：' + e.message);
    } finally {
        setButtonBusy(btn, false);
    }
}

// ==================== 进入 / 返回 ====================

let taskLoading = false;       // 进入任务期间的防重复点击锁

// URL 与当前任务同步：带 ?task_id=<id> 时刷新页面能直接回到这个任务，
// 控制台「教学任务」页的「打开」也是靠这个参数直达。
// 桌面端额外带 ?source=local|cloud 保持来源（本地与云端 id 可能重复）。
function syncTaskUrl(id, source) {
    try {
        const url = new URL(location.href);
        syncTaskSourceParam(url, id, source != null ? source : currentTaskSource);
        history.replaceState(null, '', url.toString());
    } catch (e) { /* 老浏览器不支持 URL 对象时忽略，不影响主流程 */ }
}

// 从控制台「教学任务」点「打开」进来时 URL 带着 ?task_id=（桌面端还带 source=），直接进入对应任务
async function enterTaskFromUrl() {
    const params = new URLSearchParams(location.search);
    const id = parseInt(params.get('task_id'), 10);
    if (!id) return false;
    const sourceParam = params.get('source');
    const source = (sourceParam === 'local' || sourceParam === 'cloud') ? sourceParam : null;
    await enterTask(id, source);
    // 任务已被删除 / 无权访问：enterTask 会提示并停在列表页，这里顺手清掉失效参数
    if (!currentTaskId) syncTaskUrl(null);
    return true;
}

function showTaskLoading(show, taskName) {
    const overlay = document.getElementById('taskLoadingOverlay');
    if (!overlay) return;
    const text = document.getElementById('taskLoadingText');
    if (text) {
        text.textContent = taskName
            ? '正在加载「' + taskName + '」…'
            : '正在加载任务数据…';
    }
    overlay.classList.toggle('show', !!show);
}

async function enterTask(id, source) {
    if (taskLoading) return;   // 加载期间忽略重复点击
    taskLoading = true;
    const desktop = isDesktopApp();
    let explicit = (source === 'local' || source === 'cloud') ? source : null;
    if (!explicit && desktop) {
        const urlSource = new URLSearchParams(location.search).get('source');
        if (urlSource === 'local' || urlSource === 'cloud') explicit = urlSource;
    }
    let known = taskListCache.find(function (t) {
        return Number(t.id) === Number(id) && (!explicit || taskSourceOf(t) === explicit);
    });
    if (!known && desktop && !explicit) {
        // 本地与云端 id 可能重复：无来源参数时优先云端（可用时），其次本地
        const matches = taskListCache.filter(function (t) { return Number(t.id) === Number(id); });
        if (matches.length) {
            const prefer = isDesktopCloudAvailable() ? 'cloud' : 'local';
            known = matches.find(function (t) { return taskSourceOf(t) === prefer; }) || matches[0];
        }
    }
    let candidates;
    if (!desktop) {
        candidates = ['cloud'];
    } else if (explicit) {
        candidates = [explicit];
    } else if (known) {
        candidates = [taskSourceOf(known)];
    } else {
        candidates = isDesktopCloudAvailable() ? ['cloud', 'local'] : ['local'];
    }
    showTaskLoading(true, known ? (known.name || '未命名任务') : '');
    try {
        let task = null;
        let openedSource = null;
        let lastError = null;
        for (let i = 0; i < candidates.length; i++) {
            const candidate = candidates[i];
            if (desktop && candidate === 'cloud' && !isDesktopCloudAvailable()) {
                lastError = new Error('云端暂不可用');
                continue;
            }
            try {
                if (desktop && window.ECDesktop && typeof window.ECDesktop.setActiveSource === 'function') {
                    window.ECDesktop.setActiveSource(candidate);
                }
                const data = await CloudSync.getTask(id);
                if (data && data.task) {
                    task = data.task;
                    openedSource = candidate;
                    break;
                }
                lastError = new Error('任务不存在');
            } catch (e) {
                lastError = e;
            }
        }
        if (!task) {
            if (desktop) setListActiveSource();
            showCustomAlert('打开任务失败：' + (lastError && lastError.message ? lastError.message : '任务不存在'));
            return;
        }
        currentTaskId = Number(task.id);
        currentTaskName = task.name || '未命名任务';
        currentTaskSource = openedSource;
        CloudSync.resetRevision(task.revision || 0);
        CloudSync.acceptTask(task, true);
        if (countingTaskName) countingTaskName.textContent = currentTaskName;
        document.getElementById('taskListScreen').classList.add('hidden');
        mainApp.classList.add('visible');
        CloudSync.connect(currentTaskId);
        initMainApp();
        syncTaskUrl(currentTaskId, openedSource);
    } finally {
        showTaskLoading(false);
        taskLoading = false;
    }
}

function backToTaskList() {
    CloudSync.disconnect();
    currentTaskId = null;
    currentTaskName = '';
    currentTaskSource = null;
    currentStudentName = null;
    mainApp.classList.remove('visible');
    document.getElementById('taskListScreen').classList.remove('hidden');
    syncTaskUrl(null);
    setListActiveSource();
    refreshTaskList();
    CloudSync.connect(null);
}

function backToTools() {
    if (typeof isDesktopApp === 'function' && isDesktopApp()) {
        // 桌面端没有工具列表页：回到应用内任务列表
        backToTaskList();
        return;
    }
    window.location.href = '/';
}

function openTasksConsole() {
    if (window.ECDesktop && typeof window.ECDesktop.openConsole === 'function') {
        window.ECDesktop.openConsole('tasks');
        return true;
    }
    return false;
}

// ==================== 编辑信息 / 导出 / 删除 ====================

function updateEditListHint() {
    if (!isDesktopApp()) return;
    const hint = document.getElementById('editTaskListHint');
    if (!hint) return;
    hint.textContent = editTaskSource === 'local'
        ? '可选择本地名单或云名单（云名单会复制为本地名单快照）绑定任务；选择「不绑定」则只保存当前名单快照。'
        : '仅可选择云名单绑定任务（跟随名单变化）；选择「不绑定」则只保存当前名单快照。';
}

function openEditTaskModal(task) {
    document.getElementById('editTaskId').value = task.id;
    document.getElementById('editTaskName').value = task.name || '';
    editTaskSource = taskSourceOf(task);
    setTaskModeUI('edit', task.mode || 'percent', task.steps || 3);
    // 非桌面环境保持原行为：不显示/加载名单绑定选择
    if (typeof isDesktopApp === 'function' && isDesktopApp()) {
        document.getElementById('editTaskListGroup').classList.remove('hidden');
        updateEditListHint();
        loadListsForEdit(task.list_id != null ? String(task.list_id) : '', editTaskSource);
    } else {
        const editSelect = document.getElementById('editTaskList');
        if (editSelect) editSelect.dataset.loaded = '0';
    }
    document.getElementById('editTaskModal').classList.add('show');
}

function closeEditTaskModal() {
    const modal = document.getElementById('editTaskModal');
    modal.classList.add('hiding');
    setTimeout(function () {
        modal.classList.remove('show');
        modal.classList.remove('hiding');
    }, 300);
}

async function confirmEditTask() {
    const id = document.getElementById('editTaskId').value;
    const name = (document.getElementById('editTaskName').value || '').trim();
    if (!name) { showCustomAlert('请输入任务名称'); return; }
    const btn = document.getElementById('confirmEditTaskBtn');
    setButtonBusy(btn, true, '保存中…');
    try {
        const modeInfo = getTaskMode('edit');
        const desktop = isDesktopApp();
        const source = desktop ? (editTaskSource === 'local' ? 'local' : 'cloud') : 'cloud';
        const payload = {
            name: name,
            mode: modeInfo.mode,
            steps: modeInfo.steps
        };
        // 仅当名单下拉加载成功且用户真的改了选择时才提交 list_id，
        // 避免加载失败时误把已绑定名单解绑。
        const editList = document.getElementById('editTaskList');
        if (editList && editList.dataset.loaded === '1') {
            const orig = editList.dataset.originalListValue != null
                ? editList.dataset.originalListValue
                : (editList.dataset.originalListId || '');
            if (editList.value !== orig) {
                if (!editList.value) {
                    payload.list_id = null;
                } else if (desktop) {
                    const entry = parseListBindingValue(editList.value);
                    if (!entry) {
                        payload.list_id = null;
                    } else if (window.ECDesktop && typeof window.ECDesktop.resolveListBinding === 'function') {
                        payload.list_id = await window.ECDesktop.resolveListBinding(source, entry);
                    } else {
                        payload.list_id = entry.source === source ? entry.id : null;
                    }
                } else {
                    payload.list_id = parseInt(editList.value, 10) || editList.value;
                }
            }
        }
        if (desktop) {
            const res = await desktopFetchSourceJson(source, 'tasks/' + encodeURIComponent(id), {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            if (!res || !res.ok) throw new Error((res && res.error) || '保存失败');
        } else {
            await CloudSync.updateTask(id, payload);
        }
        closeEditTaskModal();
        await refreshTaskList();
    } catch (e) {
        showCustomAlert('保存失败：' + e.message);
    } finally {
        setButtonBusy(btn, false);
    }
}

async function exportTask(id, name, taskSource) {
    try {
        let data;
        if (isDesktopApp()) {
            const source = taskSource === 'local' ? 'local' : 'cloud';
            const res = await desktopFetchSourceJson(source, 'tasks/' + encodeURIComponent(id));
            if (!res || !res.ok) throw new Error((res && res.error) || '读取失败');
            data = res.data || {};
        } else {
            data = await CloudSync.getTask(id);
        }
        if (!data || !data.task) throw new Error('任务不存在');
        // 复用导出模块：它读的是全局 appState，先把该任务的状态装进去。
        CloudSync.paint(data.task.state, true);
        exportToExcel(name || data.task.name);
    } catch (e) {
        showCustomAlert('读取任务数据失败：' + e.message);
    }
}

function deleteTaskFromList(task) {
    const source = taskSourceOf(task);
    showCustomConfirm(
        '确定删除「' + escapeHtml(task.name || '未命名任务') +
        '」吗？<br>名单、进度与评分将永久删除，其它设备上打开的同一次任务也会关闭。',
        async function (ok) {
            if (!ok) return;
            try {
                if (isDesktopApp()) {
                    const res = await desktopFetchSourceJson(source, 'tasks/' + encodeURIComponent(task.id), {
                        method: 'DELETE'
                    });
                    if (!res || !res.ok) throw new Error((res && res.error) || '删除失败');
                } else {
                    await CloudSync.deleteTask(task.id);
                }
                await refreshTaskList();
            } catch (e) {
                showCustomAlert('删除失败：' + e.message);
            }
        },
        '删除任务');
}

// ==================== 云端回调 ====================

function onCloudTaskUpdated(task) {
    if (!currentTaskId || Number(task.id) !== Number(currentTaskId)) return;
    if (task.name) {
        currentTaskName = task.name;
        if (countingTaskName) countingTaskName.textContent = task.name;
    }
}

function onCloudTaskDeleted() {
    showCustomAlert('该任务已在其它设备上删除', '提示');
    backToTaskList();
}

// ==================== 桌面端（EasyClassDesktop）适配 ====================

// 桌面壳会把所有 .home-link 隐藏（含「返回任务列表」），这里恢复应用内返回按钮，
// 并确保「返回工具列表」类外链在桌面端保持隐藏。
function ensureDesktopBackButton() {
    if (typeof isDesktopApp !== 'function' || !isDesktopApp()) return;
    document.querySelectorAll('a[href="/"]').forEach(function (el) {
        el.style.display = 'none';
    });
    const backBtn = document.getElementById('backToTasksBtn');
    if (backBtn) {
        backBtn.style.display = '';
        backBtn.classList.remove('home-link-secondary');
    }
    const toolsLink = document.querySelector('.home-link.home-link-secondary');
    if (toolsLink) toolsLink.style.display = 'none';
}

// 本地名单弹窗选中/应用名单后：刷新下拉、默认应用选中的名单，并刷新名单列表
async function handleDesktopLocalListSelected(list) {
    const entry = list && list.id != null
        ? { source: list.source === 'cloud' ? 'cloud' : 'local', id: list.id }
        : null;
    const createModal = document.getElementById('createTaskModal');
    if (createModal && createModal.classList.contains('show')) {
        if (entry && entry.source === 'local' && getCreateTargetSource() === 'cloud') {
            createTaskTargetSource = 'local';
            syncCreateTargetUI();
        }
        await loadCloudListsForCreate();
        const select = document.getElementById('createTaskCloudList');
        if (select && entry) {
            const val = encodeListBindingValue(entry);
            const exists = Array.prototype.some.call(select.options, function (o) {
                return o.value === val;
            });
            if (exists) {
                select.value = val;
                switchCreateSource('cloud');
            }
        }
    }
    const editModal = document.getElementById('editTaskModal');
    if (editModal && editModal.classList.contains('show')) {
        const editSelect = document.getElementById('editTaskList');
        if (editSelect) {
            await loadListsForEdit(editSelect.dataset.originalListId || '', editTaskSource);
        }
    }
    const loggedIn = typeof isLoggedIn !== 'undefined' && isLoggedIn;
    if (loggedIn && isDesktopCloudUsable() && typeof fetchAndRenderCloudLists === 'function') {
        fetchAndRenderCloudLists();
    }
}

// 云端可用性变化：刷新任务列表、新建弹窗的保存位置与名单选项
function handleDesktopCloudStatusChange() {
    if (typeof isDesktopApp !== 'function' || !isDesktopApp()) return;
    desktopCloudStatusSettled = true;
    if (bootstrapInProgress) {
        pendingCloudStatusRefresh = true;
        return;
    }
    syncCreateTargetUI();
    updateCreateListHint();
    const createModal = document.getElementById('createTaskModal');
    if (createModal && createModal.classList.contains('show') && createTaskSource === 'cloud') {
        loadCloudListsForCreate().catch(function () {});
    }
    if (!currentTaskId) {
        const beforeSource = window.ECDesktop && typeof window.ECDesktop.getActiveSource === 'function'
            ? window.ECDesktop.getActiveSource() : null;
        setListActiveSource();
        const afterSource = window.ECDesktop && typeof window.ECDesktop.getActiveSource === 'function'
            ? window.ECDesktop.getActiveSource() : null;
        if (beforeSource && beforeSource !== afterSource) {
            CloudSync.disconnect();
            CloudSync.connect(null);
        }
        refreshTaskList();
        if (typeof fetchUserInfo === 'function') fetchUserInfo();
    }
}

function initDesktopTaskUI() {
    if (typeof isDesktopApp !== 'function' || !isDesktopApp()) return;
    ensureDesktopBackButton();
    window.addEventListener('load', function () {
        ensureDesktopBackButton();
        setTimeout(ensureDesktopBackButton, 120);
    });
    window.addEventListener('ec-local-list-selected', function (e) {
        handleDesktopLocalListSelected(e && e.detail);
    });
    if (window.ECDesktop && typeof window.ECDesktop.onCloudStatusChange === 'function') {
        window.ECDesktop.onCloudStatusChange(handleDesktopCloudStatusChange);
    } else {
        window.addEventListener('ec-cloud-status-changed', handleDesktopCloudStatusChange);
    }
    syncCreateTargetUI();
    const consoleBtn = document.getElementById('desktopOpenConsoleBtn');
    if (consoleBtn) {
        consoleBtn.addEventListener('click', function () { openTasksConsole(); });
    }
}

// ==================== 事件绑定 ====================

function initTaskUI() {
    const $ = function (id) { return document.getElementById(id); };
    $('startTaskBtn').addEventListener('click', function () { openCreateTaskModal(); });
    $('emptyStartBtn').addEventListener('click', function () { openCreateTaskModal(); });
    $('createSourceManual').addEventListener('click', function () { switchCreateSource('manual'); });
    $('createSourceCloud').addEventListener('click', function () { switchCreateSource('cloud'); });
    Array.prototype.forEach.call(
        document.querySelectorAll('#createTargetSourceTabs .task-mode-tab'),
        function (btn) {
            btn.addEventListener('click', function () {
                if (btn.disabled) return;
                setCreateTargetSource(btn.dataset.targetSource);
            });
        }
    );
    syncCreateTargetUI();
    $('confirmCreateTaskBtn').addEventListener('click', function () { uploadNames(); });
    $('cancelCreateTaskBtn').addEventListener('click', closeCreateTaskModal);
    $('createRandamerImportBtn').addEventListener('click', importFromRandamer);
    $('confirmEditTaskBtn').addEventListener('click', confirmEditTask);
    $('cancelEditTaskBtn').addEventListener('click', closeEditTaskModal);
    bindTaskModeControls('create');
    bindTaskModeControls('edit');
    $('backToTasksBtn').addEventListener('click', function (e) {
        e.preventDefault();
        backToTaskList();
    });

    $('createTaskModal').addEventListener('click', function (e) {
        if (e.target === this) closeCreateTaskModal();
    });
    $('editTaskModal').addEventListener('click', function (e) {
        if (e.target === this) closeEditTaskModal();
    });
    $('taskListRetryBtn').addEventListener('click', refreshTaskList);
    initDesktopTaskUI();
}
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initTaskUI);
} else {
    initTaskUI();
}
