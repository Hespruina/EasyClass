/*
 * EasyCounter 多任务计票：任务列表 / 新建 / 编辑信息 / 导出 / 删除 / 进入计票
 *
 * 进入页面看到的就是任务列表（默认为空）。桌面端列表合并展示本地与云端任务，
 * 新建时按所选目标保存到本地或云端；计票中的网络与实时同步在 cloud.js。
 */
let taskListCache = [];
let createTaskSource = 'manual';   // 'manual' | 'cloud'（cloud 表示从名单选择）
// 桌面端：新建任务保存到哪个数据源（'local' | 'cloud'）；非桌面端固定 cloud
let createTaskTargetSource = 'cloud';
// 新建时若名单来自名单列表，记下它的 {source,id}：建任务时解析绑定后一起提交
let createTaskListEntry = null;
// 非桌面端旧流程：名单 id
let createTaskListId = null;
let editingTaskSource = 'cloud';
let editTaskOriginalListId = '';
let editTaskListLoaded = false;
let currentTaskSource = null;

function sourceDisplayName(source) {
    return source === 'local' ? '本地' : '云端';
}

function getActiveTaskSource() {
    return currentTaskSource === 'local' ? 'local' : 'cloud';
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
    if (createTaskTargetSource === 'cloud' && !isDesktopCloudAvailable()) return 'local';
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
    return label + ' 计票' + (sameDay + 1);
}

// ==================== 任务列表 ====================

function syncListCloudSubscription() {
    if (currentTaskId) return;
    if (!isDesktopApp()) {
        CloudSync.connect(null);        // 任务列表页订阅「任务变化」
        return;
    }
    if (isDesktopCloudAvailable()) {
        if (window.ECDesktop && typeof window.ECDesktop.setActiveSource === 'function') {
            window.ECDesktop.setActiveSource('cloud');
        }
        CloudSync.connect(null);
    } else {
        CloudSync.disconnect();
        if (window.ECDesktop && typeof window.ECDesktop.setActiveSource === 'function') {
            window.ECDesktop.setActiveSource('local');
        }
        CloudSync.setSyncStatus('云端不可用，仅显示本地任务', 'warn');
    }
}

let desktopCloudStatusBound = false;
function bindDesktopCloudStatusListener() {
    if (!isDesktopApp() || desktopCloudStatusBound) return;
    desktopCloudStatusBound = true;
    const handler = function () { handleDesktopCloudStatusChange(); };
    if (window.ECDesktop && typeof window.ECDesktop.onCloudStatusChange === 'function') {
        window.ECDesktop.onCloudStatusChange(handler);
    } else {
        window.addEventListener('ec-cloud-status-changed', handler);
    }
}

function handleDesktopCloudStatusChange() {
    if (!isDesktopApp()) return;
    updateCreateTargetUI();
    const createModal = document.getElementById('createTaskModal');
    if (createModal && createModal.classList.contains('show')) {
        const select = document.getElementById('createTaskCloudList');
        loadCloudListsForCreate(select && select.value ? select.value : null);
    }
    const settingsModal = document.getElementById('settingsModal');
    if (settingsModal && settingsModal.classList.contains('show') &&
        typeof fetchAndRenderCloudLists === 'function') {
        fetchAndRenderCloudLists();
    }
    const editModal = document.getElementById('editTaskModal');
    if (editModal && editModal.classList.contains('show')) {
        loadListsForEdit(editingTaskSource, editTaskOriginalListId);
    }
    if (!currentTaskId) {
        refreshTaskList();
        syncListCloudSubscription();
    }
}

async function bootstrapTasks() {
    // 第一个云端请求必须单独先跑完：/api/counter/tasks 会在无会话时开游客账号
    // 并下发 Cookie。等它回来再发其它请求，避免并发各建一个游客导致数据错号。
    await waitDesktopReady();
    await refreshTaskList();
    if (isDesktopApp()) bindDesktopCloudStatusListener();
    if (typeof fetchUserInfo === 'function') fetchUserInfo();
    syncListCloudSubscription();
}

async function refreshTaskList() {
    const empty = document.getElementById('taskEmpty');
    const error = document.getElementById('taskListError');
    try {
        if (isDesktopApp()) {
            await waitDesktopReady();
            const localPromise = desktopFetchSourceJson('local', 'counter/tasks') ||
                Promise.resolve({ ok: false, status: 0, data: {}, error: '本地数据不可用', source: 'local' });
            const cloudAvailable = await waitDesktopCloudStatus();
            const cloudPromise = cloudAvailable
                ? (desktopFetchSourceJson('cloud', 'counter/tasks') ||
                    Promise.resolve({ ok: false, status: 0, data: {}, error: '云端数据不可用', source: 'cloud' }))
                : Promise.resolve({ ok: false, status: 0, data: {}, error: '', source: 'cloud', skipped: true });
            const results = await Promise.all([localPromise, cloudPromise]);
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
            error.classList.add('hidden');
            renderTaskList(taskListCache);
            return;
        }
        // 非桌面端（云 Web）：保持原云端行为
        const data = await CloudSync.listTasks();
        taskListCache = Array.isArray(data.tasks)
            ? data.tasks.map(function (t) { return Object.assign({}, t, { source: 'cloud' }); })
            : [];
        error.classList.add('hidden');
        renderTaskList(taskListCache);
    } catch (e) {
        empty.classList.add('hidden');
        const text = document.getElementById('taskListErrorText');
        if (text) text.textContent = '加载失败：' + e.message;
        error.classList.remove('hidden');
    }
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

    const desktop = isDesktopApp();
    tasks.forEach(function (task, index) {
        const taskSource = task.source === 'local' ? 'local' : 'cloud';
        const card = document.createElement('div');
        card.className = 'task-card';
        card.dataset.id = task.id;
        card.dataset.source = taskSource;
        card.style.animationDelay = Math.min(index, 8) * 0.04 + 's';

        const main = document.createElement('div');
        main.className = 'task-card-main';

        const name = document.createElement('div');
        name.className = 'task-card-name';
        name.textContent = task.name || '未命名计票';

        if (desktop) {
            const nameRow = document.createElement('div');
            nameRow.className = 'task-card-name-row';
            const badgeWrap = document.createElement('span');
            badgeWrap.innerHTML = desktopSourceBadgeHtml(taskSource);
            if (badgeWrap.firstChild) nameRow.appendChild(badgeWrap.firstChild);
            nameRow.appendChild(name);
            main.appendChild(nameRow);
        } else {
            main.appendChild(name);
        }

        const meta = document.createElement('div');
        meta.className = 'task-card-meta';
        const voted = document.createElement('span');
        voted.className = 'task-votes';
        voted.textContent = '已投票 ';
        const votedNum = document.createElement('b');
        votedNum.textContent = Number(task.total_votes) || 0;
        voted.appendChild(votedNum);
        const people = document.createElement('span');
        people.className = 'task-people';
        people.textContent = (Number(task.item_count) || 0) + ' 人';
        meta.appendChild(voted);
        meta.appendChild(people);

        const times = document.createElement('div');
        times.className = 'task-card-times';
        times.textContent = '创建 ' + formatTaskTime(task.created_at) +
                            ' · 修改 ' + formatTaskTime(task.updated_at);

        main.appendChild(meta);
        main.appendChild(times);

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
                else if (pair[0] === 'export') exportTask(task.id, taskSource);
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

// ==================== 新建计票 ====================

function updateCreateTargetUI() {
    const group = document.getElementById('createTaskTargetGroup');
    if (!group) return;
    if (!isDesktopApp()) {
        group.classList.add('hidden');
        return;
    }
    group.classList.remove('hidden');
    const available = isDesktopCloudAvailable();
    if (!available) createTaskTargetSource = 'local';
    if (createTaskTargetSource !== 'local') createTaskTargetSource = 'cloud';

    const cloudBtn = document.getElementById('createTargetCloud');
    const localBtn = document.getElementById('createTargetLocal');
    if (cloudBtn) {
        cloudBtn.disabled = !available;
        cloudBtn.classList.toggle('active', createTaskTargetSource === 'cloud');
    }
    if (localBtn) localBtn.classList.toggle('active', createTaskTargetSource === 'local');
    const hint = document.getElementById('createTargetHint');
    if (hint) {
        hint.textContent = available
            ? '云端任务保存在账号云端，多设备实时同步；本地任务仅保存在本机。'
            : '云端暂不可用，本次只能保存到本地。';
    }
}

function selectCreateTargetSource(source) {
    if (!isDesktopApp()) return;
    if (source === 'cloud' && !isDesktopCloudAvailable()) return;
    const select = document.getElementById('createTaskCloudList');
    const prevValue = select && select.value ? select.value : null;
    createTaskTargetSource = source === 'local' ? 'local' : 'cloud';
    updateCreateTargetUI();
    loadCloudListsForCreate(prevValue);
}

function openCreateTaskModal(prefillNames) {
    const nameEl = document.getElementById('createTaskName');
    nameEl.value = '';
    nameEl.placeholder = defaultTaskName();
    createTaskListId = null;
    createTaskListEntry = null;
    const hasPrefill = Array.isArray(prefillNames) && prefillNames.length > 0;
    document.getElementById('createTaskNames').value =
        hasPrefill ? prefillNames.join('\n') : '';
    createTaskTargetSource = isDesktopApp() && !isDesktopCloudAvailable() ? 'local' : 'cloud';
    updateCreateTargetUI();
    switchCreateSource('manual');
    const modal = document.getElementById('createTaskModal');
    modal.classList.add('show');
    const loadPromise = loadCloudListsForCreate(null);
    if (isDesktopApp() && !hasPrefill) {
        Promise.resolve(loadPromise).then(function () {
            // 桌面端保存到本地且没有预填名单时，有激活的本地名单就默认选中
            if (getCreateTargetSource() !== 'local') return;
            if (createTaskSource !== 'manual') return;
            if (!modal.classList.contains('show')) return;
            const textarea = document.getElementById('createTaskNames');
            if (textarea && textarea.value.trim()) return;
            if (!window.ECDesktop || typeof window.ECDesktop.getActiveLocalList !== 'function') return;
            return Promise.resolve(window.ECDesktop.getActiveLocalList()).then(function (active) {
                if (!active || active.id == null) return;
                if (createTaskSource !== 'manual') return;
                if (!modal.classList.contains('show')) return;
                const area = document.getElementById('createTaskNames');
                if (area && area.value.trim()) return;
                const select = document.getElementById('createTaskCloudList');
                if (!select) return;
                const value = encodeListBindingValue({ source: 'local', id: active.id });
                const exists = Array.prototype.some.call(select.options, function (o) {
                    return o.value === value;
                });
                if (!exists) return;
                select.value = value;
                switchCreateSource('cloud');
            });
        }).catch(function () { /* 下拉加载失败不影响手动输入 */ });
    } else if (loadPromise && typeof loadPromise.catch === 'function') {
        loadPromise.catch(function () { /* 下拉加载失败不影响手动输入 */ });
    }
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

async function loadDesktopListOptions(select, opts) {
    const options = opts || {};
    select.innerHTML = '';
    select.dataset.loaded = '0';
    const loading = document.createElement('option');
    loading.value = '';
    loading.textContent = '加载中…';
    select.appendChild(loading);
    try {
        const lists = await Promise.resolve(desktopGetUnifiedLists({ forSource: options.forSource }));
        const items = (Array.isArray(lists) ? lists : []).filter(function (l) {
            if (!l || l.id == null) return false;
            if (options.forSource === 'cloud' && l.source !== 'cloud') return false;
            return true;
        });
        select.innerHTML = '';
        if (items.length === 0) {
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = options.emptyText || '暂无可选名单';
            select.appendChild(opt);
            select.dataset.loaded = '1';
            return [];
        }
        const first = document.createElement('option');
        first.value = '';
        first.textContent = options.allowUnbound
            ? (options.unboundLabel || '不绑定名单（仅保存当前名单快照）')
            : (options.placeholder || '请选择一份名单');
        select.appendChild(first);
        items.forEach(function (l) {
            const opt = document.createElement('option');
            opt.value = encodeListBindingValue({ source: l.source, id: l.id });
            opt.textContent = (l.name || ('#' + l.id)) + '（' + (Number(l.item_count) || 0) +
                ' 人）· ' + sourceDisplayName(l.source);
            select.appendChild(opt);
        });
        select.dataset.loaded = '1';
        if (options.currentValue !== undefined && options.currentValue !== null &&
            String(options.currentValue) !== '') {
            const wanted = String(options.currentValue);
            const exists = Array.prototype.some.call(select.options, function (o) {
                return o.value === wanted;
            });
            if (exists) select.value = wanted;
        }
        return items;
    } catch (e) {
        select.innerHTML = '';
        const opt = document.createElement('option');
        opt.value = '';
        if (options.allowUnbound) {
            opt.textContent = '名单加载失败（保存时不修改绑定）';
        } else {
            opt.textContent = '名单加载失败：' + (e && e.message ? e.message : e);
        }
        select.appendChild(opt);
        select.dataset.loaded = '0';
        return [];
    }
}

async function loadCloudListsForCreate(preferValue) {
    const select = document.getElementById('createTaskCloudList');
    if (!select) return [];
    if (!isDesktopApp()) {
        // 非桌面端：保持原云端名单下拉行为
        select.innerHTML = '';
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
                opt.textContent = '暂无云名单，请先到控制台创建';
                select.appendChild(opt);
                return lists;
            }
            const placeholder = document.createElement('option');
            placeholder.value = '';
            placeholder.textContent = '请选择一份云名单';
            select.appendChild(placeholder);
            lists.forEach(function (l) {
                const opt = document.createElement('option');
                opt.value = l.list_id;
                opt.textContent = l.name + '（' + (Number(l.item_count) || 0) + ' 人）';
                select.appendChild(opt);
            });
            return lists;
        } catch (e) {
            select.innerHTML = '';
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = '云名单加载失败：' + e.message;
            select.appendChild(opt);
            return [];
        }
    }
    const targetSource = getCreateTargetSource();
    let preferred = '';
    if (typeof preferValue === 'string') preferred = preferValue;
    else if (preferValue && preferValue.id != null) preferred = encodeListBindingValue(preferValue);
    return loadDesktopListOptions(select, {
        forSource: targetSource,
        placeholder: targetSource === 'cloud' ? '请选择一份云名单' : '请选择一份名单',
        emptyText: targetSource === 'cloud'
            ? '暂无云名单，请先到控制台创建'
            : '暂无名单，可点击下方「管理本地名单」创建',
        currentValue: preferred
    });
}

let editListsLoadToken = 0;

async function loadListsForEdit(taskSource, currentListId) {
    const select = document.getElementById('editTaskList');
    if (!select) return;
    const source = taskSource === 'local' ? 'local' : 'cloud';
    const origId = currentListId != null && currentListId !== '' ? String(currentListId) : '';
    const origValue = origId ? encodeListBindingValue({ source: source, id: origId }) : '';
    select.dataset.originalValue = origValue;
    select.dataset.loaded = '0';
    const token = ++editListsLoadToken;
    await loadDesktopListOptions(select, {
        forSource: source,
        allowUnbound: true,
        unboundLabel: source === 'cloud'
            ? '不绑定云名单（仅保存当前名单快照）'
            : '不绑定名单（仅保存当前名单快照）',
        currentValue: origValue
    });
    if (token !== editListsLoadToken) return;
    if (select.dataset.loaded !== '1') {
        editTaskListLoaded = false;
        return;
    }
    if (origValue && select.value !== origValue) {
        const opt = document.createElement('option');
        opt.value = origValue;
        opt.textContent = '当前绑定名单（#' + origId + ' · ' + sourceDisplayName(source) + '）';
        select.appendChild(opt);
        select.value = origValue;
    }
    editTaskListLoaded = true;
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
    setButtonBusy(btn, true, '创建中…');
    try {
        let data;
        let taskSource = 'cloud';
        if (isDesktopApp()) {
            taskSource = getCreateTargetSource();
            let listId = null;
            if (createTaskListEntry) {
                if (!window.ECDesktop || typeof window.ECDesktop.resolveListBinding !== 'function') {
                    throw new Error('桌面适配层不可用');
                }
                listId = await window.ECDesktop.resolveListBinding(taskSource, createTaskListEntry);
            }
            const body = { name: name, names: names };
            if (listId !== null && listId !== undefined && listId !== '') body.list_id = listId;
            const res = await desktopFetchSourceJson(taskSource, 'counter/tasks', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
            if (!res || !res.ok) throw new Error((res && res.error) || '创建失败');
            data = res.data || {};
        } else {
            data = await CloudSync.createTask(name, names, createTaskListId);
        }
        createTaskListId = null;
        createTaskListEntry = null;
        closeCreateTaskModal();
        await refreshTaskList();
        const id = data.task && data.task.id;
        if (isDesktopApp()) {
            // 桌面端并存模型：新建后留在合并列表，由用户手动打开
            showCustomAlert('计票任务「' + escapeHtml(name) + '」已创建，可在列表中打开。', '创建成功');
        } else {
            showCustomConfirm(
                '计票任务「' + escapeHtml(name) + '」已创建。<br><br>是否立即进入计票？',
                function (ok) { if (ok && id) enterTask(id, taskSource); },
                '创建成功');
        }
    } catch (e) {
        showCustomAlert('创建失败：' + e.message);
    } finally {
        setButtonBusy(btn, false);
    }
}

// ==================== 进入 / 返回 ====================

let taskLoading = false;       // 进入计票期间的防重复点击锁

// URL 与当前计票任务同步：带 ?task_id=<id>（桌面端附 &source=local|cloud）时
// 刷新页面能直接回到这次计票，控制台「计票进程」的「打开」也靠这个参数直达。
function syncTaskUrl(id, source) {
    try {
        const url = new URL(location.href);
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
        history.replaceState(null, '', url.toString());
    } catch (e) { /* 老浏览器不支持 URL 对象时忽略，不影响主流程 */ }
}

// 从控制台「计票进程」点「打开」进来时 URL 带着 ?task_id=&source=，直接进入对应任务
async function enterTaskFromUrl() {
    const params = new URLSearchParams(location.search);
    const id = parseInt(params.get('task_id'), 10);
    if (!id) return false;
    let source = 'cloud';
    if (isDesktopApp()) {
        const raw = params.get('source');
        source = (raw === 'local' || raw === 'cloud') ? raw : null;
    }
    await enterTask(id, source);
    // 任务已被删除 / 无权访问：enterTask 会提示并停在列表页，这里顺手清掉失效参数
    if (!currentTaskId) syncTaskUrl(null, null);
    return true;
}

function resolveEnterTaskSource(id, source) {
    if (!isDesktopApp()) return 'cloud';
    if (source === 'local' || source === 'cloud') return source;
    const candidates = taskListCache.filter(function (t) { return Number(t.id) === Number(id); });
    if (candidates.length) {
        if (isDesktopCloudAvailable()) {
            const cloudMatch = candidates.find(function (t) { return t.source === 'cloud'; });
            if (cloudMatch) return 'cloud';
        }
        return candidates[0].source === 'local' ? 'local' : 'cloud';
    }
    return isDesktopCloudAvailable() ? 'cloud' : 'local';
}

function showTaskLoading(show, taskName) {
    const overlay = document.getElementById('taskLoadingOverlay');
    if (!overlay) return;
    const text = document.getElementById('taskLoadingText');
    if (text) {
        text.textContent = taskName
            ? '正在加载「' + taskName + '」…'
            : '正在加载计票数据…';
    }
    overlay.classList.toggle('show', !!show);
}

async function enterTask(id, source) {
    if (taskLoading) return;   // 加载期间忽略重复点击
    taskLoading = true;
    const taskSource = resolveEnterTaskSource(id, source);
    const known = taskListCache.find(function (t) {
        return Number(t.id) === Number(id) && (!t.source || t.source === taskSource);
    }) || taskListCache.find(function (t) { return Number(t.id) === Number(id); });
    showTaskLoading(true, known ? (known.name || '未命名计票') : '');
    try {
        let task;
        try {
            if (isDesktopApp()) {
                const res = await desktopFetchSourceJson(taskSource, 'counter/tasks/' + encodeURIComponent(id));
                if (!res || !res.ok) throw new Error((res && res.error) || '打开失败');
                task = res.data && res.data.task;
                if (!task) throw new Error('计票任务不存在');
            } else {
                const result = await CloudSync.getTask(id);
                task = result.task;
            }
        } catch (e) {
            showCustomAlert('打开计票失败：' + e.message);
            return;
        }
        if (isDesktopApp() && window.ECDesktop && typeof window.ECDesktop.setActiveSource === 'function') {
            window.ECDesktop.setActiveSource(taskSource);
        }
        currentTaskId = Number(task.id);
        currentTaskSource = taskSource;
        CloudSync.resetRevision(task.revision || 0);
        CloudSync.acceptTask(task, true);
        const label = document.getElementById('countingTaskName');
        if (label) label.textContent = task.name || '未命名计票';
        document.getElementById('taskListScreen').classList.add('hidden');
        mainApp.classList.add('visible');
        if (isDesktopApp() && taskSource === 'local') {
            // 本地任务不建立云端 WebSocket 同步，也不轮询云端
            CloudSync.attachLocalTask(currentTaskId);
        } else {
            CloudSync.connect(currentTaskId);
        }
        initMainApp();                 // 操作方式自动检测（无弹窗），直接初始化主界面
        syncTaskUrl(currentTaskId, taskSource);
    } finally {
        showTaskLoading(false);
        taskLoading = false;
    }
}

function backToTaskList() {
    CloudSync.disconnect();
    currentTaskId = null;
    currentTaskSource = null;
    mainApp.classList.remove('visible');
    document.getElementById('taskListScreen').classList.remove('hidden');
    syncTaskUrl(null, null);
    refreshTaskList();
    syncListCloudSubscription();
}

function backToTools() {
    // 桌面端没有独立的工具列表站点，回到应用内任务列表
    if (isDesktopApp()) {
        backToTaskList();
        return;
    }
    window.location.href = '/';
}

// ==================== 编辑信息 / 导出 / 删除 ====================

function openEditTaskModal(task) {
    editingTaskSource = task && task.source === 'local' ? 'local' : 'cloud';
    document.getElementById('editTaskId').value = task.id;
    document.getElementById('editTaskName').value = task.name || '';
    editTaskOriginalListId = (task.list_id === undefined || task.list_id === null) ? '' : String(task.list_id);
    editTaskListLoaded = false;
    const group = document.getElementById('editTaskListGroup');
    if (isDesktopApp()) {
        if (group) group.classList.remove('hidden');
        const label = document.querySelector('label[for="editTaskList"]');
        if (label) label.textContent = editingTaskSource === 'cloud' ? '绑定云名单' : '绑定名单';
        const hint = document.getElementById('editTaskListHint');
        if (hint) {
            hint.textContent = editingTaskSource === 'cloud'
                ? '云端任务只能绑定云名单；名单增删人会同步到本次计票，票数按姓名保留。'
                : '本地任务可绑定本地名单或云名单（云名单会复制为本地名单）；名单增删人会同步到本次计票，票数按姓名保留。';
        }
        loadListsForEdit(editingTaskSource, editTaskOriginalListId);
    } else {
        if (group) group.classList.add('hidden');
        const select = document.getElementById('editTaskList');
        if (select) select.dataset.loaded = '0';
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
    if (!name) { showCustomAlert('请输入计票名称'); return; }
    const btn = document.getElementById('confirmEditTaskBtn');
    setButtonBusy(btn, true, '保存中…');
    try {
        if (isDesktopApp()) {
            const source = editingTaskSource === 'local' ? 'local' : 'cloud';
            const payload = { name: name };
            const editList = document.getElementById('editTaskList');
            if (editList && editList.dataset.loaded === '1') {
                const origValue = editList.dataset.originalValue || '';
                if (editList.value !== origValue) {
                    if (editList.value) {
                        const entry = parseListBindingValue(editList.value);
                        if (!entry) throw new Error('无效的名单选择');
                        if (source === 'cloud' && entry.source === 'local') {
                            throw new Error('云端任务不能绑定本地名单');
                        }
                        if (source === 'local' && entry.source === 'cloud' && !isDesktopCloudAvailable()) {
                            throw new Error('云端不可用，请选择本地名单');
                        }
                        if (!window.ECDesktop || typeof window.ECDesktop.resolveListBinding !== 'function') {
                            throw new Error('桌面适配层不可用');
                        }
                        payload.list_id = await window.ECDesktop.resolveListBinding(source, entry);
                    } else {
                        payload.list_id = null;
                    }
                }
            }
            const res = await desktopFetchSourceJson(source, 'counter/tasks/' + encodeURIComponent(id), {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            if (!res || !res.ok) throw new Error((res && res.error) || '保存失败');
        } else {
            await CloudSync.renameTask(id, name);
        }
        editTaskListLoaded = false;
        closeEditTaskModal();
        await refreshTaskList();
    } catch (e) {
        showCustomAlert('保存失败：' + e.message);
    } finally {
        setButtonBusy(btn, false);
    }
}

async function exportTask(id, source) {
    const taskSource = source === 'local' ? 'local' : 'cloud';
    try {
        let data;
        if (isDesktopApp()) {
            const res = await desktopFetchSourceJson(taskSource, 'counter/tasks/' + encodeURIComponent(id));
            if (!res || !res.ok) throw new Error((res && res.error) || '读取任务失败');
            data = res.data || {};
        } else {
            data = await CloudSync.getTask(id);
        }
        if (!data.task || !data.task.state) throw new Error('任务数据不完整');
        // 复用现有导出 / 海报模块：它们读的是全局 appState，先把该任务的状态装进去。
        // 列表页没有 currentTaskId，键盘快捷键已被拦住，不会误触发。
        CloudSync.paint(data.task.state, true);
        openExportModal();
    } catch (e) {
        showCustomAlert('读取计票数据失败：' + e.message);
    }
}

function deleteTaskFromList(task) {
    const taskSource = task && task.source === 'local' ? 'local' : 'cloud';
    const tail = taskSource === 'local'
        ? '名单与票数将永久删除。'
        : '名单与票数将永久删除，其它设备上打开的同一次计票也会关闭。';
    showCustomConfirm(
        '确定删除「' + escapeHtml(task.name || '未命名计票') + '」吗？<br>' + tail,
        async function (ok) {
            if (!ok) return;
            try {
                if (isDesktopApp()) {
                    const res = await desktopFetchSourceJson(taskSource,
                        'counter/tasks/' + encodeURIComponent(task.id), { method: 'DELETE' });
                    if (!res || !res.ok) throw new Error((res && res.error) || '删除失败');
                } else {
                    await CloudSync.deleteTask(task.id);
                }
                await refreshTaskList();
            } catch (e) {
                showCustomAlert('删除失败：' + e.message);
            }
        },
        '删除计票');
}

// ==================== 桌面端名单变化联动 ====================

async function refreshDesktopListsUI(selectedList) {
    if (!isDesktopApp()) return;
    updateCreateTargetUI();
    const createModal = document.getElementById('createTaskModal');
    if (createModal && createModal.classList.contains('show')) {
        if (selectedList && selectedList.id != null) {
            const entry = {
                source: selectedList.source === 'cloud' ? 'cloud' : 'local',
                id: selectedList.id
            };
            if (entry.source === 'local') createTaskTargetSource = 'local';
            updateCreateTargetUI();
            switchCreateSource('cloud');
            loadCloudListsForCreate(encodeListBindingValue(entry));
        } else {
            const select = document.getElementById('createTaskCloudList');
            const current = select && select.value ? select.value : null;
            loadCloudListsForCreate(current);
        }
    }
    const editModal = document.getElementById('editTaskModal');
    if (editModal && editModal.classList.contains('show')) {
        await loadListsForEdit(editingTaskSource, editTaskOriginalListId);
    }
    if (typeof fetchAndRenderCloudLists === 'function') fetchAndRenderCloudLists();
}

// ==================== 云端回调 ====================

// 服务端轻量通知（votes_changed）：某任务的已投票数变了，卡片就地更新，
// 不再整列表重拉。只可能在任务列表页收到（进计票页后订阅的是 state）。
function onCloudVotesChanged(taskId, totalVotes) {
    if (taskId === undefined || taskId === null) return;
    const num = document.querySelector(
        '.task-card[data-id="' + taskId + '"][data-source="cloud"] .task-votes b');
    if (num) num.textContent = Number(totalVotes) || 0;
}

function onCloudTaskUpdated(task) {
    if (!currentTaskId || Number(task.id) !== Number(currentTaskId)) return;
    if (isDesktopApp() && currentTaskSource === 'local') return;
    const label = document.getElementById('countingTaskName');
    if (label && task.name) label.textContent = task.name;
}

function onCloudTaskDeleted() {
    if (isDesktopApp() && currentTaskSource === 'local') return;
    showCustomAlert('该计票任务已在其它设备上删除', '提示');
    backToTaskList();
}

// ==================== 事件绑定 ====================

function initTaskUI() {
    const $ = function (id) { return document.getElementById(id); };
    $('startTaskBtn').addEventListener('click', function () { openCreateTaskModal(); });
    $('emptyStartBtn').addEventListener('click', function () { openCreateTaskModal(); });
    $('createSourceManual').addEventListener('click', function () { switchCreateSource('manual'); });
    $('createSourceCloud').addEventListener('click', function () { switchCreateSource('cloud'); });
    const targetCloudBtn = $('createTargetCloud');
    if (targetCloudBtn) targetCloudBtn.addEventListener('click', function () { selectCreateTargetSource('cloud'); });
    const targetLocalBtn = $('createTargetLocal');
    if (targetLocalBtn) targetLocalBtn.addEventListener('click', function () { selectCreateTargetSource('local'); });
    $('confirmCreateTaskBtn').addEventListener('click', function () { uploadNames(); });
    $('cancelCreateTaskBtn').addEventListener('click', closeCreateTaskModal);
    $('createRandamerImportBtn').addEventListener('click', importFromRandamer);
    $('confirmEditTaskBtn').addEventListener('click', confirmEditTask);
    $('cancelEditTaskBtn').addEventListener('click', closeEditTaskModal);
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
}
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initTaskUI);
} else {
    initTaskUI();
}
