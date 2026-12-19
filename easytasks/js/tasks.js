/*
 * EasyTasks 多任务：任务列表 / 新建 / 编辑信息 / 导出 / 删除 / 进入任务
 *
 * 进入页面看到的就是任务列表（默认为空）。所有数据来自云端，本文件只负责 UI，
 * 网络与实时同步在 cloud.js。
 */
let taskListCache = [];
let createTaskSource = 'manual';   // 'manual' | 'cloud'
// 新建时若名单来自云名单，记下它的 id：建任务时一起提交，让这个任务**跟随**那份名单
// （名单增删人后台同步，进度与星级按姓名保留）。手动输入时为 null。
let createTaskListId = null;
let currentTaskName = '';
let taskListRefreshTimer = null;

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
    // 桌面端：先等本地/云端模式初选完成，再开始数据请求与 WebSocket 建连
    if (typeof waitDesktopReady === 'function') await waitDesktopReady();
    // 第一个云端请求必须单独先跑完：/api/tasks 会在无会话时开游客账号
    // 并下发 Cookie。等它回来再发其它请求，避免并发各建一个游客导致数据错号。
    await refreshTaskList();
    if (typeof fetchUserInfo === 'function') fetchUserInfo();
    CloudSync.connect(null);        // 任务列表页订阅「任务变化」
}

async function refreshTaskList() {
    const empty = document.getElementById('taskEmpty');
    const error = document.getElementById('taskListError');
    try {
        const data = await CloudSync.listTasks();
        taskListCache = Array.isArray(data.tasks) ? data.tasks : [];
        error.classList.add('hidden');
        renderTaskOverview(data);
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
    if (!tasks || tasks.length === 0) {
        empty.classList.remove('hidden');
        return;
    }
    empty.classList.add('hidden');

    tasks.forEach(function (task, index) {
        const card = document.createElement('div');
        card.className = 'task-card';
        card.dataset.id = task.id;
        card.style.animationDelay = Math.min(index, 8) * 0.04 + 's';

        const main = document.createElement('div');
        main.className = 'task-card-main';

        const name = document.createElement('div');
        name.className = 'task-card-name';
        name.textContent = task.name || '未命名任务';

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

        main.appendChild(name);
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
                else if (pair[0] === 'export') exportTask(task.id, task.name);
                else deleteTaskFromList(task);
            });
            actions.appendChild(btn);
        });

        card.appendChild(main);
        card.appendChild(actions);
        card.addEventListener('click', function () { enterTask(task.id); });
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

function openCreateTaskModal(prefillNames) {
    const nameEl = document.getElementById('createTaskName');
    nameEl.value = '';
    nameEl.placeholder = defaultTaskName();
    createTaskListId = null;
    const hadPrefill = Array.isArray(prefillNames) && prefillNames.length > 0;
    document.getElementById('createTaskNames').value =
        hadPrefill ? prefillNames.join('\n') : '';
    setTaskModeUI('create', 'percent', 3);
    switchCreateSource('manual');
    loadCloudListsForCreate().then(function () {
        // 本地模式：未预填名单且用户未切换来源时，有激活的本地名单就直接选中
        if (hadPrefill || typeof isDesktopLocalMode !== 'function' || !isDesktopLocalMode()) return;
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
}

// 填充「选择名单」下拉（新建 / 编辑共用）。本地模式下名单接口会被自动改写，
// 返回的本地名单与云名单结构一致，且 list_id 可直接作为任务绑定 id。
async function loadListOptions(select, options) {
    const opts = options || {};
    const localMode = typeof isDesktopLocalMode === 'function' && isDesktopLocalMode();
    select.innerHTML = '';
    select.dataset.loaded = '0';
    const loading = document.createElement('option');
    loading.value = '';
    loading.textContent = '加载中…';
    select.appendChild(loading);
    try {
        const data = await CloudSync.api('api/cloud-lists/list');
        const lists = Array.isArray(data.lists) ? data.lists : [];
        select.innerHTML = '';
        if (lists.length === 0) {
            const opt = document.createElement('option');
            opt.value = '';
            if (opts.allowUnbound) {
                opt.textContent = (localMode ? '暂无本地名单' : '暂无云名单') + '（不绑定）';
            } else {
                opt.textContent = opts.emptyText ||
                    (localMode ? '暂无本地名单' : '暂无云名单，请先到控制台创建');
            }
            select.appendChild(opt);
            select.dataset.loaded = '1';
            return lists;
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
                (localMode ? '请选择一份本地名单' : '请选择一份云名单');
            select.appendChild(placeholder);
        }
        lists.forEach(function (l) {
            const opt = document.createElement('option');
            opt.value = l.list_id;
            opt.textContent = l.name + '（' + (Number(l.item_count) || 0) + ' 人）';
            select.appendChild(opt);
        });
        select.dataset.loaded = '1';
        if (opts.currentValue !== undefined && opts.currentValue !== null &&
            String(opts.currentValue) !== '') {
            select.value = String(opts.currentValue);
        }
        // 本地模式：当前未选名单时默认应用激活的本地名单
        if (localMode && !select.value && opts.applyActiveLocal &&
            window.ECDesktop && typeof window.ECDesktop.getActiveLocalList === 'function') {
            try {
                const active = await window.ECDesktop.getActiveLocalList();
                if (active && active.id != null) {
                    const val = String(active.id);
                    const exists = Array.prototype.some.call(select.options, function (o) {
                        return o.value === val;
                    });
                    if (exists) select.value = val;
                }
            } catch (e) { /* 激活名单读取失败不影响手动选择 */ }
        }
        return lists;
    } catch (e) {
        select.innerHTML = '';
        const opt = document.createElement('option');
        opt.value = '';
        if (opts.allowUnbound) {
            opt.textContent = '名单加载失败（保存时不修改绑定）';
        } else {
            opt.textContent = (localMode ? '本地名单加载失败：' : '云名单加载失败：') + e.message;
        }
        select.appendChild(opt);
        select.dataset.loaded = '0';
        return [];
    }
}

function loadCloudListsForCreate() {
    const select = document.getElementById('createTaskCloudList');
    const localMode = typeof isDesktopLocalMode === 'function' && isDesktopLocalMode();
    return loadListOptions(select, {
        placeholder: localMode ? '请选择一份本地名单' : '请选择一份云名单',
        emptyText: localMode ? '暂无本地名单，可点击下方「管理本地名单」创建' : '暂无云名单，请先到控制台创建',
        applyActiveLocal: true
    });
}

let editListsLoadToken = 0;

// 编辑任务弹窗的名单绑定下拉：默认选中当前绑定的名单（task.list_id）
async function loadListsForEdit(currentListId) {
    const select = document.getElementById('editTaskList');
    if (!select) return;
    const orig = currentListId != null ? String(currentListId) : '';
    select.dataset.originalListId = orig;
    select.dataset.loaded = '0';
    const token = ++editListsLoadToken;
    await loadListOptions(select, {
        allowUnbound: true,
        unboundLabel: '不绑定名单（仅保存当前名单快照）',
        currentValue: orig,
        applyActiveLocal: false
    });
    if (token !== editListsLoadToken) return;
    if (select.dataset.loaded !== '1') return;
    if (orig && select.value !== orig) {
        const opt = document.createElement('option');
        opt.value = orig;
        opt.textContent = '当前绑定名单（#' + orig + '）';
        select.appendChild(opt);
        select.value = orig;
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
    setButtonBusy(btn, true, '创建中…');
    try {
        const data = await CloudSync.createTask(name, names, modeInfo.mode, modeInfo.steps,
            createTaskListId);
        createTaskListId = null;
        closeCreateTaskModal();
        await refreshTaskList();
        const id = data.task && data.task.id;
        showCustomConfirm(
            '任务「' + escapeHtml(name) + '」已创建。<br><br>是否立即进入？',
            function (ok) { if (ok && id) enterTask(id); },
            '创建成功');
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
function syncTaskUrl(id) {
    try {
        const url = new URL(location.href);
        if (id) url.searchParams.set('task_id', id);
        else url.searchParams.delete('task_id');
        history.replaceState(null, '', url.toString());
    } catch (e) { /* 老浏览器不支持 URL 对象时忽略，不影响主流程 */ }
}

// 从控制台「教学任务」点「打开」进来时 URL 带着 ?task_id=，直接进入对应任务
async function enterTaskFromUrl() {
    const id = parseInt(new URLSearchParams(location.search).get('task_id'), 10);
    if (!id) return false;
    await enterTask(id);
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

async function enterTask(id) {
    if (taskLoading) return;   // 加载期间忽略重复点击
    taskLoading = true;
    const known = taskListCache.find(function (t) { return Number(t.id) === Number(id); });
    showTaskLoading(true, known ? (known.name || '未命名任务') : '');
    try {
        let task;
        try {
            const data = await CloudSync.getTask(id);
            task = data.task;
        } catch (e) {
            showCustomAlert('打开任务失败：' + e.message);
            return;
        }
        currentTaskId = Number(task.id);
        currentTaskName = task.name || '未命名任务';
        CloudSync.resetRevision(task.revision || 0);
        CloudSync.acceptTask(task, true);
        if (countingTaskName) countingTaskName.textContent = currentTaskName;
        document.getElementById('taskListScreen').classList.add('hidden');
        mainApp.classList.add('visible');
        CloudSync.connect(currentTaskId);
        initMainApp();
        syncTaskUrl(currentTaskId);
    } finally {
        showTaskLoading(false);
        taskLoading = false;
    }
}

function backToTaskList() {
    CloudSync.disconnect();
    currentTaskId = null;
    currentTaskName = '';
    currentStudentName = null;
    mainApp.classList.remove('visible');
    document.getElementById('taskListScreen').classList.remove('hidden');
    syncTaskUrl(null);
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

function openEditTaskModal(task) {
    document.getElementById('editTaskId').value = task.id;
    document.getElementById('editTaskName').value = task.name || '';
    setTaskModeUI('edit', task.mode || 'percent', task.steps || 3);
    // 非桌面环境保持原行为：不显示/加载名单绑定选择
    if (typeof isDesktopApp === 'function' && isDesktopApp()) {
        document.getElementById('editTaskListGroup').classList.remove('hidden');
        loadListsForEdit(task.list_id != null ? String(task.list_id) : '');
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
        const payload = {
            name: name,
            mode: modeInfo.mode,
            steps: modeInfo.steps
        };
        // 仅当名单下拉加载成功且用户真的改了选择时才提交 list_id，
        // 避免加载失败时误把已绑定名单解绑。
        const editList = document.getElementById('editTaskList');
        if (editList && editList.dataset.loaded === '1') {
            const orig = editList.dataset.originalListId || '';
            if (editList.value !== orig) {
                payload.list_id = editList.value
                    ? (parseInt(editList.value, 10) || editList.value)
                    : null;
            }
        }
        await CloudSync.updateTask(id, payload);
        closeEditTaskModal();
        await refreshTaskList();
    } catch (e) {
        showCustomAlert('保存失败：' + e.message);
    } finally {
        setButtonBusy(btn, false);
    }
}

async function exportTask(id, name) {
    try {
        const data = await CloudSync.getTask(id);
        // 复用导出模块：它读的是全局 appState，先把该任务的状态装进去。
        CloudSync.paint(data.task.state, true);
        exportToExcel(name || data.task.name);
    } catch (e) {
        showCustomAlert('读取任务数据失败：' + e.message);
    }
}

function deleteTaskFromList(task) {
    showCustomConfirm(
        '确定删除「' + escapeHtml(task.name || '未命名任务') +
        '」吗？<br>名单、进度与评分将永久删除，其它设备上打开的同一次任务也会关闭。',
        async function (ok) {
            if (!ok) return;
            try {
                await CloudSync.deleteTask(task.id);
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

// 本地名单弹窗选中/应用名单后：刷新下拉、默认应用选中的本地名单，并刷新名单列表
async function handleDesktopLocalListSelected(list) {
    const createModal = document.getElementById('createTaskModal');
    if (createModal && createModal.classList.contains('show')) {
        await loadCloudListsForCreate();
        const select = document.getElementById('createTaskCloudList');
        if (select && list && list.id != null) {
            const val = String(list.id);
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
            await loadListsForEdit(editSelect.dataset.originalListId || '');
        }
    }
    const localMode = typeof isDesktopLocalMode === 'function' && isDesktopLocalMode();
    const loggedIn = typeof isLoggedIn !== 'undefined' && isLoggedIn;
    if ((localMode || loggedIn) && typeof fetchAndRenderCloudLists === 'function') {
        fetchAndRenderCloudLists();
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
