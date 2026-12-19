// 易积分 · 桌面端积分表管理（本地 + 云端合并列表，按条目来源显式请求对应 API）
import { toast, escapeHtml } from './ui.js';

const MAX_SCORE_TABLES = 50;

let refs = {};
let onOpenTable = null;
let tables = [];           // 合并列表：[{ ...table, source: 'local' | 'cloud' }]
let formLists = { local: [], cloud: [] };
let groupPackages = { local: [], cloud: [] };
let activeListId = null;
let activeListName = '';
let editingId = null;
let editingSource = 'local';
let archivesTableId = null;
let archivesSource = 'local';
let listRefreshTimer = null;
let cloudChangeTimer = null;
let loadSeq = 0;
let loadingCloud = false;
let inited = false;
let formOpen = false;
let formSubmitBusy = false;

/* ============ 环境 / 来源辅助 ============ */

function isDesktop() {
  return !!(window.ECDesktop && window.ECDesktop.isDesktop);
}

function cloudAvailable() {
  if (!isDesktop()) return true;
  if (typeof window.ECDesktop.isCloudAvailable === 'function') {
    return !!window.ECDesktop.isCloudAvailable();
  }
  return true;
}

function normalizeSource(source) {
  return source === 'local' ? 'local' : 'cloud';
}

function sourceLabel(source) {
  return source === 'local' ? '本地' : '云端';
}

function sourceBadgeHtml(source) {
  const s = normalizeSource(source);
  if (isDesktop() && window.ECDesktop && typeof window.ECDesktop.sourceBadgeHtml === 'function') {
    return window.ECDesktop.sourceBadgeHtml(s);
  }
  return '<span class="ec-source-badge ec-source-' + s + '">' + sourceLabel(s) + '</span>';
}

/* 显式来源请求：桌面端走 ECDesktop.fetchSourceJson；非桌面端兜底走原云端 API */
async function requestSource(source, subpath, options) {
  options = options || {};
  const method = options.method || 'GET';
  const init = {};
  if (method !== 'GET') init.method = method;
  if (options.body !== undefined) {
    init.method = method;
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(options.body);
  }
  if (isDesktop() && window.ECDesktop && typeof window.ECDesktop.fetchSourceJson === 'function') {
    const res = await window.ECDesktop.fetchSourceJson(normalizeSource(source), subpath, init);
    if (!res || !res.ok) {
      const err = new Error((res && res.error) || ('请求失败' + (res && res.status ? ' (' + res.status + ')' : '')));
      err.status = res ? res.status : 0;
      throw err;
    }
    return res.data || {};
  }
  const resp = await fetch('/easycore/api/' + subpath, { credentials: 'include', ...init });
  let data = null;
  try { data = await resp.json(); } catch (e) { /* 非 JSON 响应 */ }
  if (!resp.ok) {
    throw new Error((data && (data.error || data.message)) || ('请求失败 (' + resp.status + ')'));
  }
  return data || {};
}

async function requestSourceSafe(source, subpath, options) {
  try {
    const data = await requestSource(source, subpath, options);
    return { ok: true, data: data || {} };
  } catch (e) {
    return { ok: false, error: (e && e.message) || '请求失败' };
  }
}

/* ============ 初始化 ============ */

export function initManage(options) {
  if (inited) return;
  inited = true;
  onOpenTable = (options && options.onOpenTable) || null;
  refs = {
    list: document.getElementById('manageList'),
    sub: document.getElementById('manageSub'),
    refreshBtn: document.getElementById('manageRefreshBtn'),
    listsBtn: document.getElementById('manageListsBtn'),
    createBtn: document.getElementById('manageCreateBtn'),
    formOverlay: document.getElementById('tableFormModal'),
    formTitle: document.getElementById('tableFormTitle'),
    formClose: document.getElementById('tableFormClose'),
    nameInput: document.getElementById('tableNameInput'),
    sourceRow: document.getElementById('tableSourceRow'),
    sourceSelect: document.getElementById('tableSourceSelect'),
    listLabel: document.getElementById('tableListLabel'),
    listSelect: document.getElementById('tableListSelect'),
    listManageBtn: document.getElementById('tableListManageBtn'),
    groupSelect: document.getElementById('tableGroupSelect'),
    offsetMode: document.getElementById('tableOffsetMode'),
    ratioRow: document.getElementById('tableRatioRow'),
    ratioPlus: document.getElementById('tableRatioPlus'),
    ratioMinus: document.getElementById('tableRatioMinus'),
    cycle: document.getElementById('tableCycle'),
    daysRow: document.getElementById('tableDaysRow'),
    days: document.getElementById('tableDays'),
    initial: document.getElementById('tableInitialScore'),
    formNote: document.getElementById('tableFormNote'),
    formCancel: document.getElementById('tableFormCancel'),
    formSubmit: document.getElementById('tableFormSubmit'),
    archivesOverlay: document.getElementById('archivesModal'),
    archivesTitle: document.getElementById('archivesTitle'),
    archivesList: document.getElementById('archivesList'),
    archivesClose: document.getElementById('archivesClose'),
    archivesDone: document.getElementById('archivesDone'),
  };
  bindEvents();
  if (window.ECDesktop && typeof window.ECDesktop.onLocalListSelected === 'function') {
    window.ECDesktop.onLocalListSelected((list) => handleLocalListSelected(list));
  } else {
    window.addEventListener('ec-local-list-selected', (e) => {
      handleLocalListSelected(e && e.detail);
    });
  }
  // 云端状态变化：合并列表自动刷新（云端不可用时仅展示本地，不发起云端请求）
  if (isDesktop() && window.ECDesktop && typeof window.ECDesktop.onCloudStatusChange === 'function') {
    window.ECDesktop.onCloudStatusChange(scheduleCloudStatusChange);
  } else {
    window.addEventListener('ec-cloud-status-changed', scheduleCloudStatusChange);
  }
}

function bindEvents() {
  if (refs.refreshBtn) refs.refreshBtn.addEventListener('click', () => refreshManage());
  if (refs.listsBtn) refs.listsBtn.addEventListener('click', openLocalLists);
  if (refs.listManageBtn) refs.listManageBtn.addEventListener('click', openLocalLists);
  if (refs.createBtn) refs.createBtn.addEventListener('click', () => openForm(null, null));

  if (refs.list) {
    refs.list.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      if (action === 'create') { openForm(null, null); return; }
      const id = parseInt(btn.dataset.id, 10);
      if (!id) return;
      const source = normalizeSource(btn.dataset.source);
      if (action === 'open') { if (onOpenTable) onOpenTable(id, source); }
      else if (action === 'edit') openForm(id, source);
      else if (action === 'archives') openArchives(id, source);
      else if (action === 'archive') archiveTable(id, source, btn);
      else if (action === 'reset') resetTable(id, source, btn);
      else if (action === 'delete') deleteTable(id, source, btn);
    });
  }

  if (refs.formOverlay) {
    refs.formOverlay.addEventListener('click', (e) => {
      if (e.target === refs.formOverlay) closeForm();
    });
  }
  if (refs.formClose) refs.formClose.addEventListener('click', closeForm);
  if (refs.formCancel) refs.formCancel.addEventListener('click', closeForm);
  if (refs.formSubmit) refs.formSubmit.addEventListener('click', submitForm);
  if (refs.offsetMode) refs.offsetMode.addEventListener('change', updateFormVisibility);
  if (refs.cycle) refs.cycle.addEventListener('change', updateFormVisibility);
  if (refs.sourceSelect) refs.sourceSelect.addEventListener('change', onTargetSourceChange);
  if (refs.listSelect) {
    refs.listSelect.addEventListener('change', () => {
      renderGroupOptions(null, null);
      updateFormNote();
    });
  }
  if (refs.nameInput) {
    refs.nameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submitForm();
    });
  }

  if (refs.archivesOverlay) {
    refs.archivesOverlay.addEventListener('click', (e) => {
      if (e.target === refs.archivesOverlay) closeArchives();
    });
  }
  if (refs.archivesClose) refs.archivesClose.addEventListener('click', closeArchives);
  if (refs.archivesDone) refs.archivesDone.addEventListener('click', closeArchives);
  if (refs.archivesList) {
    refs.archivesList.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-branch-id]');
      if (!btn) return;
      const archiveId = parseInt(btn.dataset.branchId, 10);
      if (archiveId) branchFromArchive(archiveId, btn);
    });
  }
}

function openLocalLists() {
  if (window.ECDesktop && typeof window.ECDesktop.openLocalLists === 'function') {
    try {
      const p = window.ECDesktop.openLocalLists();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) { /* 忽略 */ }
  }
}

function handleLocalListSelected(list) {
  const rawId = list && (list.id != null ? list.id : list.list_id);
  const id = rawId != null ? parseInt(rawId, 10) : NaN;
  if (Number.isFinite(id) && id > 0) activeListId = id;
  if (list && list.name) activeListName = list.name;
  if (listRefreshTimer) clearTimeout(listRefreshTimer);
  listRefreshTimer = setTimeout(async () => {
    listRefreshTimer = null;
    try {
      if (refs.list) renderTables();
      if (!formOpen || formSubmitBusy) return;
      if (getTargetSource() !== 'local') return;
      const keepGroup = refs.groupSelect ? refs.groupSelect.value : '';
      await refreshFormDataAndOptions(null, keepGroup);
    } catch (e) { /* 静默 */ }
  }, 0);
}

function scheduleCloudStatusChange() {
  if (cloudChangeTimer) clearTimeout(cloudChangeTimer);
  cloudChangeTimer = setTimeout(() => {
    cloudChangeTimer = null;
    applyCloudStatusChange();
  }, 0);
}

function applyCloudStatusChange() {
  const panel = document.getElementById('manage-panel');
  if (panel && panel.classList.contains('active')) refreshManage();
  if (formOpen) {
    if (refs.sourceSelect && !editingId && !cloudAvailable() && refs.sourceSelect.value === 'cloud') {
      refs.sourceSelect.value = 'local';
    }
    const prevListVal = refs.listSelect ? refs.listSelect.value : '';
    const prevGroupVal = refs.groupSelect ? refs.groupSelect.value : '';
    updateSourceSelector();
    refreshFormDataAndOptions(decodeListValue(prevListVal), prevGroupVal).catch(() => {});
  }
}

/* ============ 数据加载 ============ */

async function refreshActiveListId() {
  if (!isDesktop() || !window.ECDesktop || typeof window.ECDesktop.getActiveLocalList !== 'function') return;
  try {
    const active = await window.ECDesktop.getActiveLocalList();
    if (active && active.id != null) {
      const id = Number(active.id);
      if (Number.isFinite(id) && id > 0) activeListId = id;
      if (active.name) activeListName = active.name;
    }
  } catch (e) { /* 忽略 */ }
}

function normalizeListEntries(entries, fallbackSource) {
  return (Array.isArray(entries) ? entries : []).map((l) => {
    if (!l || l.id == null) return null;
    const id = Number(l.id);
    if (!Number.isFinite(id) || id <= 0) return null;
    const source = l.source === 'local' ? 'local' : (l.source === 'cloud' ? 'cloud' : fallbackSource);
    return {
      id: id,
      name: l.name || '',
      item_count: Number(l.item_count != null ? l.item_count : (l.count || 0)) || 0,
      source: source,
    };
  }).filter(Boolean);
}

async function loadUnifiedLists(forSource, includeCloudForLocal) {
  if (!isDesktop() || !window.ECDesktop || typeof window.ECDesktop.getUnifiedLists !== 'function') {
    return [];
  }
  try {
    const opts = { forSource: forSource };
    if (forSource === 'local') opts.includeCloudForLocal = !!includeCloudForLocal;
    const list = await window.ECDesktop.getUnifiedLists(opts);
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

async function loadPackages(source) {
  try {
    const data = await requestSource(source, 'group-packages');
    const list = Array.isArray(data.packages) ? data.packages : [];
    return list.map((p) => Object.assign({}, p, { source: source }));
  } catch (e) {
    return [];
  }
}

async function loadFormData() {
  const cloudOk = cloudAvailable();
  const localListsP = loadUnifiedLists('local', cloudOk).then((list) => normalizeListEntries(list, 'local'));
  const cloudListsP = cloudOk
    ? loadUnifiedLists('cloud', true).then((list) => normalizeListEntries(list, 'cloud'))
    : Promise.resolve([]);
  const localPackagesP = loadPackages('local');
  const cloudPackagesP = cloudOk ? loadPackages('cloud') : Promise.resolve([]);
  const parts = await Promise.all([localListsP, cloudListsP, localPackagesP, cloudPackagesP]);
  formLists.local = parts[0] || [];
  formLists.cloud = parts[1] || [];
  groupPackages.local = parts[2] || [];
  groupPackages.cloud = parts[3] || [];
}

export async function refreshManage() {
  if (!refs.list) return;
  const seq = ++loadSeq;
  refs.list.innerHTML = '<div class="empty-tip manage-loading">加载积分表中…</div>';
  if (refs.sub) refs.sub.textContent = '正在加载积分表…';

  const cloudOk = cloudAvailable();
  loadingCloud = cloudOk;
  const cloudPromise = cloudOk
    ? requestSourceSafe('cloud', 'score/tables')
    : Promise.resolve(null);

  const localResult = await Promise.all([
    requestSourceSafe('local', 'score/tables'),
    refreshActiveListId(),
  ]).then((arr) => arr[0]);
  if (seq !== loadSeq) return;

  if (!cloudOk && !localResult.ok) {
    loadingCloud = false;
    refs.list.innerHTML = '<div class="empty-tip">加载失败：' + escapeHtml(localResult.error || '未知错误') + '</div>';
    if (refs.sub) refs.sub.textContent = '';
    return;
  }

  const localTables = localResult.ok && Array.isArray(localResult.data.tables)
    ? localResult.data.tables.map((t) => Object.assign({}, t, { source: 'local' }))
    : [];
  if (!cloudOk) loadingCloud = false;
  tables = localTables.slice();
  renderTables();

  if (cloudOk) {
    const cloudResult = await cloudPromise;
    if (seq !== loadSeq) return;
    loadingCloud = false;
    if (!localResult.ok && (!cloudResult || !cloudResult.ok)) {
      refs.list.innerHTML = '<div class="empty-tip">加载失败：'
        + escapeHtml((cloudResult && cloudResult.error) || localResult.error || '未知错误') + '</div>';
      if (refs.sub) refs.sub.textContent = '';
      return;
    }
    const cloudTables = cloudResult && cloudResult.ok && Array.isArray(cloudResult.data.tables)
      ? cloudResult.data.tables.map((t) => Object.assign({}, t, { source: 'cloud' }))
      : [];
    tables = localTables.concat(cloudTables);
    renderTables();
  }
}

/* ============ 列表渲染 ============ */

function findTable(id, source) {
  const sid = Number(id);
  const src = normalizeSource(source);
  return tables.find((t) => Number(t.id) === sid && t.source === src);
}

function scoreOffsetLabel(t) {
  if (t.offset_mode === 'direct') return '直接抵消（1:1）';
  if (t.offset_mode === 'ratio') {
    return '比例抵消（' + (t.offset_plus || 1) + ' 加分抵 ' + (t.offset_minus || 1) + ' 扣分）';
  }
  return '不抵消';
}

function scoreCycleLabel(t) {
  const map = { week: '自然周', month: '自然月', year: '自然年', lunar: '中国传统年', days: '指定天数', manual: '手动归档' };
  if (t.archive_cycle === 'days') return '每 ' + (t.archive_days || 7) + ' 天归档';
  return map[t.archive_cycle] || '手动归档';
}

function renderTables() {
  if (!refs.list) return;
  const localCount = tables.filter((t) => t.source === 'local').length;
  const cloudCount = tables.filter((t) => t.source === 'cloud').length;
  if (refs.sub) {
    let sub = '共 ' + tables.length + ' 个积分表 · 本地 ' + localCount + ' · 云端 ' + cloudCount;
    if (loadingCloud) sub = '共 ' + tables.length + ' 个积分表 · 正在加载云端…';
    else if (isDesktop() && !cloudAvailable()) sub += ' · 云端暂不可用，仅显示本地';
    if (activeListName) sub += ' · 当前本地名单：' + activeListName;
    refs.sub.textContent = sub;
  }
  if (!tables.length) {
    if (loadingCloud) {
      refs.list.innerHTML = '<div class="empty-tip manage-loading">加载积分表中…</div>';
      return;
    }
    refs.list.innerHTML = '<div class="manage-empty">'
      + '<div class="me-title">暂无积分表</div>'
      + '<div class="me-desc">创建一个积分表并绑定名单后，即可开始加减分。</div>'
      + '<button class="m-btn primary" type="button" data-action="create">新建积分表</button>'
      + '</div>';
    return;
  }
  refs.list.innerHTML = tables.map((t) => {
    const source = normalizeSource(t.source);
    const listName = t.list_name || '（名单已失效）';
    const groupTag = (t.group_package_kind && t.group_package_id)
      ? '<span class="mc-tag">按小组分类</span>' : '';
    return '<div class="manage-card">'
      + '<div class="mc-head"><span class="mc-title">' + escapeHtml(t.name || '未命名积分表') + '</span>'
      +   sourceBadgeHtml(source) + groupTag + '</div>'
      + '<div class="mc-meta">'
      +   '<span>名单：<b>' + escapeHtml(listName) + '</b>（' + (t.item_count || 0) + ' 人）</span>'
      +   '<span>加分 <b class="pos">+' + (t.total_add || 0) + '</b> · 扣分 <b class="neg">−' + (t.total_deduct || 0) + '</b></span>'
      + '</div>'
      + '<div class="mc-meta">'
      +   '<span>抵消：' + escapeHtml(scoreOffsetLabel(t)) + '</span>'
      +   '<span>归档：' + escapeHtml(scoreCycleLabel(t)) + '</span>'
      + '</div>'
      + '<div class="mc-actions">'
      +   '<button class="m-btn primary" type="button" data-action="open" data-id="' + t.id + '" data-source="' + source + '">打开</button>'
      +   '<button class="m-btn" type="button" data-action="edit" data-id="' + t.id + '" data-source="' + source + '">编辑</button>'
      +   '<button class="m-btn" type="button" data-action="archives" data-id="' + t.id + '" data-source="' + source + '">归档历史</button>'
      +   '<button class="m-btn" type="button" data-action="archive" data-id="' + t.id + '" data-source="' + source + '">手动归档</button>'
      +   '<button class="m-btn" type="button" data-action="reset" data-id="' + t.id + '" data-source="' + source + '">重置</button>'
      +   '<button class="m-btn danger" type="button" data-action="delete" data-id="' + t.id + '" data-source="' + source + '">删除</button>'
      + '</div>'
      + '</div>';
  }).join('');
}

/* ============ 新建 / 编辑表单 ============ */

function listValue(source, id) {
  return normalizeSource(source) + ':' + id;
}

function decodeListValue(value) {
  const text = String(value || '');
  const idx = text.indexOf(':');
  if (idx <= 0) return null;
  const source = text.slice(0, idx);
  if (source !== 'local' && source !== 'cloud') return null;
  const id = parseInt(text.slice(idx + 1), 10);
  if (!Number.isFinite(id) || id <= 0) return null;
  return { source: source, id: id };
}

function getTargetSource() {
  if (editingId) return normalizeSource(editingSource);
  if (!isDesktop()) return 'cloud';
  const val = refs.sourceSelect ? refs.sourceSelect.value : 'local';
  let source = val === 'local' ? 'local' : 'cloud';
  if (source === 'cloud' && !cloudAvailable()) source = 'local';
  return source;
}

function updateSourceSelector() {
  if (!refs.sourceRow || !refs.sourceSelect) return;
  if (!isDesktop()) {
    refs.sourceRow.style.display = 'none';
    return;
  }
  refs.sourceRow.style.display = '';
  const available = cloudAvailable();
  const cloudOpt = refs.sourceSelect.querySelector('option[value="cloud"]');
  if (cloudOpt) {
    cloudOpt.disabled = !available;
    cloudOpt.textContent = available ? '云端' : '云端（当前不可用）';
  }
  if (editingId) {
    refs.sourceSelect.value = normalizeSource(editingSource);
    refs.sourceSelect.disabled = true;
  } else {
    refs.sourceSelect.disabled = false;
    if (!available && refs.sourceSelect.value === 'cloud') refs.sourceSelect.value = 'local';
  }
}

function updateListChrome(target) {
  if (refs.listLabel) {
    refs.listLabel.textContent = target === 'cloud' ? '绑定的云名单' : '绑定的名单';
  }
  if (refs.listManageBtn) {
    refs.listManageBtn.style.display = target === 'local' ? '' : 'none';
  }
}

function renderListOptions(selectedEntry) {
  const sel = refs.listSelect;
  if (!sel) return;
  const target = getTargetSource();
  let opts = (target === 'cloud' ? formLists.cloud : formLists.local).slice();
  if (target === 'cloud') {
    opts = opts.filter((l) => l.source === 'cloud');
  }
  const seen = new Set();
  opts = opts.filter((l) => {
    const key = l.source + ':' + l.id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  let want = selectedEntry
    ? { source: normalizeSource(selectedEntry.source), id: Number(selectedEntry.id) }
    : null;

  if (editingId && want && !opts.some((l) => l.source === want.source && l.id === want.id)) {
    const cur = findTable(editingId, editingSource);
    if (cur && normalizeSource(editingSource) === want.source && Number(cur.list_id) === want.id) {
      opts.unshift({
        id: want.id,
        source: want.source,
        name: selectedEntry.name || cur.list_name || ('名单 #' + want.id),
        item_count: selectedEntry.item_count != null ? selectedEntry.item_count : (cur.item_count || 0),
      });
    }
  }

  updateListChrome(target);
  if (!opts.length) {
    sel.innerHTML = '<option value="">'
      + (target === 'cloud' ? '（暂无可用云名单）' : '（暂无可用名单）') + '</option>';
    sel.value = '';
    return;
  }

  sel.innerHTML = opts.map((l) => '<option value="' + escapeHtml(listValue(l.source, l.id)) + '">'
    + escapeHtml(l.name || '未命名名单') + '（' + (l.item_count || 0) + ' 人）· '
    + sourceLabel(l.source) + '</option>').join('');

  let chosen = '';
  if (want && opts.some((l) => l.source === want.source && l.id === want.id)) {
    chosen = listValue(want.source, want.id);
  }
  if (!chosen && !editingId && target === 'local' && activeListId != null) {
    const hit = opts.find((l) => l.source === 'local' && l.id === activeListId);
    if (hit) chosen = listValue(hit.source, hit.id);
  }
  if (!chosen) chosen = listValue(opts[0].source, opts[0].id);
  sel.value = chosen;
}

function groupLabel(pkg) {
  const counts = (pkg.group_count || 0) + ' 组 / ' + (pkg.member_count || 0) + ' 人';
  const suffix = pkg.kind === 'auto' ? ' · 座位表自动' : '';
  return (pkg.name || '未命名小组包') + '（' + counts + '）' + suffix;
}

function renderGroupOptions(boundKind, boundId) {
  const sel = refs.groupSelect;
  if (!sel) return;
  const target = getTargetSource();
  const listEntry = decodeListValue(refs.listSelect ? refs.listSelect.value : '');
  let matched = [];
  if (listEntry) {
    if (target === 'cloud' && listEntry.source === 'cloud') {
      matched = groupPackages.cloud.filter((p) => Number(p.list_id) === listEntry.id);
    } else if (target === 'local' && listEntry.source === 'local') {
      matched = groupPackages.local.filter((p) => Number(p.list_id) === listEntry.id);
    }
  }
  let html = '<option value="">不按小组分类</option>';
  matched.forEach((p) => {
    const value = p.kind === 'auto'
      ? 'auto:' + p.seat_chart_id
      : 'manual:' + p.package_id;
    html += '<option value="' + escapeHtml(value) + '">' + escapeHtml(groupLabel(p))
      + ' · ' + sourceLabel(target) + '</option>';
  });
  sel.innerHTML = html;

  let want = '';
  if (boundKind && boundId) {
    const cur = editingId ? findTable(editingId, editingSource) : null;
    const bindingOnCurList = cur && listEntry
      && listEntry.source === normalizeSource(editingSource)
      && listEntry.id === Number(cur.list_id);
    if (bindingOnCurList) want = boundKind + ':' + boundId;
  }
  if (want) {
    if (![...sel.options].some((o) => o.value === want)) {
      const opt = document.createElement('option');
      opt.value = want;
      opt.textContent = (boundKind === 'auto' ? '座位表 #' : '小组包 #') + boundId + '（当前绑定）';
      sel.appendChild(opt);
    }
    sel.value = want;
  } else {
    sel.value = '';
  }
}

function updateFormVisibility() {
  if (refs.ratioRow) refs.ratioRow.style.display = refs.offsetMode.value === 'ratio' ? '' : 'none';
  if (refs.daysRow) refs.daysRow.style.display = refs.cycle.value === 'days' ? '' : 'none';
}

function updateFormNote() {
  if (!refs.formNote) return;
  const target = getTargetSource();
  const listEntry = decodeListValue(refs.listSelect ? refs.listSelect.value : '');

  if (editingId) {
    const cur = findTable(editingId, editingSource);
    if (normalizeSource(editingSource) === 'cloud' && !cloudAvailable()) {
      refs.formNote.textContent = '云端当前不可用，暂时无法保存修改。';
      refs.formNote.classList.add('warn');
      refs.formSubmit.disabled = true;
      return;
    }
    const curEntry = cur ? { source: normalizeSource(cur.source), id: Number(cur.list_id) } : null;
    const changed = curEntry && listEntry
      && (listEntry.source !== curEntry.source || listEntry.id !== curEntry.id);
    if (changed) {
      let text = '更换名单后学生按姓名重新对应：仍在名单里的保留积分，新名单多出来的人以初始分加入，'
        + '原名单里不再有的人会被移出（本周期流水一并清除，归档历史不受影响）。'
        + '已绑定的小组分类会随之解除。';
      if (normalizeSource(editingSource) === 'local' && listEntry.source === 'cloud') {
        text += ' 所选云名单会先复制为本地名单再绑定。';
      }
      refs.formNote.textContent = text;
    } else {
      refs.formNote.textContent = '积分表始终跟随所绑定的名单：名单增删人这里自动同步，新同学以初始分加入。';
    }
    refs.formNote.classList.remove('warn');
    if (!formSubmitBusy) refs.formSubmit.disabled = false;
    return;
  }

  if (target === 'cloud' && !cloudAvailable()) {
    refs.formNote.textContent = '云端当前不可用，请保存到本地。';
    refs.formNote.classList.add('warn');
    refs.formSubmit.disabled = true;
    return;
  }

  const lists = target === 'cloud'
    ? formLists.cloud.filter((l) => l.source === 'cloud')
    : formLists.local;
  if (!lists.length) {
    refs.formNote.textContent = target === 'cloud'
      ? '还没有可用的云名单，请先在 EasyCore 控制台创建云名单。'
      : '还没有可用的名单，请先点击「本地名单管理」创建本地名单，或选择云端名单。';
    refs.formNote.classList.add('warn');
    refs.formSubmit.disabled = true;
    return;
  }
  if (!listEntry) {
    refs.formNote.textContent = '请选择要绑定的名单。';
    refs.formNote.classList.add('warn');
    refs.formSubmit.disabled = true;
    return;
  }
  const list = lists.find((l) => l.source === listEntry.source && l.id === listEntry.id);
  if (!list) {
    refs.formNote.textContent = '请选择要绑定的名单。';
    refs.formNote.classList.add('warn');
    refs.formSubmit.disabled = true;
    return;
  }
  if ((list.item_count || 0) === 0) {
    refs.formNote.textContent = '该名单还没有学生，请先往名单里添加学生。';
    refs.formNote.classList.add('warn');
    refs.formSubmit.disabled = true;
    return;
  }
  let text = '该名单共 ' + list.item_count + ' 人，创建后即为每人建立初始积分；之后名单增删人会同步过来。';
  if (target === 'local' && list.source === 'cloud') {
    text += ' 创建时会把这份云名单复制为本地名单并绑定。';
  }
  refs.formNote.textContent = text;
  refs.formNote.classList.remove('warn');
  if (!formSubmitBusy) refs.formSubmit.disabled = false;
}

function onTargetSourceChange() {
  if (editingId) return;
  if (refs.sourceSelect && refs.sourceSelect.value === 'cloud' && !cloudAvailable()) {
    refs.sourceSelect.value = 'local';
  }
  updateSourceSelector();
  renderListOptions(null);
  renderGroupOptions(null, null);
  updateFormNote();
}

async function refreshFormDataAndOptions(preferSelected, keepGroupValue) {
  await loadFormData();
  if (!formOpen) return;
  let selected = preferSelected || null;
  if (editingId) {
    const cur = findTable(editingId, editingSource);
    if (cur) {
      selected = {
        source: normalizeSource(editingSource),
        id: Number(cur.list_id),
        name: cur.list_name,
        item_count: cur.item_count,
      };
    }
  }
  renderListOptions(selected);
  let gKind = null;
  let gId = null;
  if (keepGroupValue) {
    const parts = String(keepGroupValue).split(':');
    gKind = parts[0];
    gId = parseInt(parts[1], 10) || null;
  }
  renderGroupOptions(gKind, gId);
  updateFormVisibility();
  updateFormNote();
}

async function openForm(tableId, source) {
  const editing = tableId ? Number(tableId) : null;
  const editSource = normalizeSource(source);
  if (editing) {
    const cur = findTable(editing, editSource);
    if (!cur) { toast('积分表不存在', true); return; }
  }
  editingId = editing;
  editingSource = editing ? editSource : 'local';
  const cloudOkBefore = cloudAvailable();
  await Promise.all([loadFormData(), refreshActiveListId()]);
  if (cloudAvailable() !== cloudOkBefore) await loadFormData();
  const cur = editingId ? findTable(editingId, editingSource) : null;
  if (editingId && !cur) { toast('积分表不存在', true); editingId = null; return; }

  formOpen = true;
  refs.formTitle.textContent = editingId ? '编辑积分表' : '创建积分表';
  refs.formSubmit.textContent = editingId ? '保存' : '创建';
  refs.nameInput.value = cur ? (cur.name || '') : '';
  refs.listSelect.disabled = false;

  if (refs.sourceSelect) {
    if (editingId) {
      refs.sourceSelect.value = normalizeSource(editingSource);
    } else {
      refs.sourceSelect.value = cloudAvailable() ? 'cloud' : 'local';
    }
  }
  updateSourceSelector();

  renderListOptions(cur ? {
    source: normalizeSource(editingSource),
    id: Number(cur.list_id),
    name: cur.list_name,
    item_count: cur.item_count,
  } : null);
  refs.offsetMode.value = cur ? (cur.offset_mode || 'none') : 'none';
  refs.ratioPlus.value = String(cur && cur.offset_plus ? cur.offset_plus : 2);
  refs.ratioMinus.value = String(cur && cur.offset_minus ? cur.offset_minus : 2);
  refs.cycle.value = cur ? (cur.archive_cycle || 'manual') : 'manual';
  refs.days.value = String(cur && cur.archive_days ? cur.archive_days : 7);
  refs.initial.value = String(cur ? (cur.initial_score || 0) : 0);
  renderGroupOptions(cur ? cur.group_package_kind : null, cur ? cur.group_package_id : null);
  updateFormVisibility();
  updateFormNote();
  refs.formOverlay.classList.add('show');
  setTimeout(() => refs.nameInput.focus(), 60);
}

function closeForm() {
  if (refs.formOverlay) refs.formOverlay.classList.remove('show');
  formOpen = false;
  editingId = null;
  editingSource = 'local';
  if (refs.formSubmit) {
    refs.formSubmit.disabled = false;
    refs.formSubmit.textContent = '创建';
  }
}

async function withButtonBusy(btn, label, fn) {
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = label; }
  try {
    return await fn();
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old; }
  }
}

function resolveListEntryId(targetSource, entry) {
  if (!isDesktop() || !window.ECDesktop || typeof window.ECDesktop.resolveListBinding !== 'function') {
    return Promise.resolve(entry ? entry.id : null);
  }
  return window.ECDesktop.resolveListBinding(targetSource, {
    source: normalizeSource(entry.source),
    id: entry.id,
  });
}

async function submitForm() {
  if (formSubmitBusy) return;
  const name = (refs.nameInput.value || '').trim();
  if (!name) { toast('请输入积分表名称', true); return; }

  const targetId = editingId;
  const editingTable = targetId ? findTable(targetId, editingSource) : null;
  if (targetId && !editingTable) { toast('积分表不存在', true); return; }
  const targetSource = targetId ? normalizeSource(editingSource) : getTargetSource();
  if (targetSource === 'cloud' && !cloudAvailable()) {
    toast('云端当前不可用，请保存到本地', true);
    return;
  }
  if (!targetId) {
    const sameSourceCount = tables.filter((t) =>
      t.source === targetSource && !t.shared && !t.owner_is_sub).length;
    if (sameSourceCount >= MAX_SCORE_TABLES) {
      toast('积分表数量已达上限 (' + MAX_SCORE_TABLES + ')', true);
      return;
    }
  }

  const body = {
    name,
    offset_mode: refs.offsetMode.value,
    offset_plus: parseInt(refs.ratioPlus.value, 10) || 1,
    offset_minus: parseInt(refs.ratioMinus.value, 10) || 1,
    archive_cycle: refs.cycle.value,
    archive_days: parseInt(refs.days.value, 10) || 7,
    initial_score: parseInt(refs.initial.value, 10) || 0,
  };
  const pickedEntry = decodeListValue(refs.listSelect ? refs.listSelect.value : '');
  const pickedGroup = refs.groupSelect ? refs.groupSelect.value : '';

  let resolvedListId = null;
  let resolveChangedList = false;
  if (!targetId) {
    if (!pickedEntry) { toast('请选择要绑定的名单', true); return; }
    resolveChangedList = true;
  } else if (pickedEntry && editingTable
    && !(pickedEntry.source === normalizeSource(editingTable.source)
      && pickedEntry.id === Number(editingTable.list_id))) {
    resolveChangedList = true;
  }
  if (resolveChangedList) {
    try {
      resolvedListId = await resolveListEntryId(targetSource, pickedEntry);
    } catch (e) {
      toast((e && e.message) || '名单处理失败', true);
      return;
    }
    if (!resolvedListId) { toast('名单处理失败', true); return; }
  }

  if (!targetId) {
    body.list_id = resolvedListId;
    if (pickedGroup) {
      body.group_package_kind = pickedGroup.split(':')[0];
      body.group_package_id = parseInt(pickedGroup.split(':')[1], 10) || null;
    }
  } else {
    if (resolveChangedList && Number(resolvedListId) !== Number(editingTable.list_id)) {
      body.list_id = resolvedListId;
    }
    const curGroup = editingTable && editingTable.group_package_kind && editingTable.group_package_id
      ? editingTable.group_package_kind + ':' + editingTable.group_package_id : '';
    if (pickedGroup !== curGroup) {
      body.group_package_kind = pickedGroup ? pickedGroup.split(':')[0] : null;
      body.group_package_id = pickedGroup
        ? (parseInt(pickedGroup.split(':')[1], 10) || null) : null;
    }
  }

  formSubmitBusy = true;
  const btn = refs.formSubmit;
  const oldText = btn.textContent;
  btn.disabled = true;
  btn.textContent = targetId ? '保存中…' : '创建中…';
  try {
    const subpath = targetId ? 'score/tables/' + targetId : 'score/tables';
    await requestSource(targetSource, subpath, {
      method: targetId ? 'PUT' : 'POST',
      body: body,
    });
    formSubmitBusy = false;
    closeForm();
    toast(targetId ? '已保存' : '已创建');
    await refreshManage();
  } catch (e) {
    toast((e && e.message) || (targetId ? '保存失败' : '创建失败'), true);
  } finally {
    formSubmitBusy = false;
    btn.disabled = false;
    btn.textContent = oldText;
  }
}

/* ============ 归档 / 重置 / 删除 / 分支 ============ */

async function archiveTable(id, source, btn) {
  const t = findTable(id, source);
  if (!t) return;
  const ok = window.confirm('确定要立即归档积分表「' + t.name + '」吗？\n'
    + '将把当前数据快照存入归档历史，并清空当前周期积分、所有学生回到初始分，开始新周期（表不停用，可继续加减分）。');
  if (!ok) return;
  await withButtonBusy(btn, '归档中…', async () => {
    try {
      await requestSource(t.source, 'score/tables/' + id + '/ops', { method: 'POST', body: { op: 'archive' } });
      toast('已归档');
      await refreshManage();
    } catch (e) {
      toast((e && e.message) || '归档失败', true);
    }
  });
}

async function resetTable(id, source, btn) {
  const t = findTable(id, source);
  if (!t) return;
  const ok = window.confirm('确定要重置积分表「' + t.name + '」吗？\n'
    + '将清空全部加减分记录，所有学生回到初始积分。此操作不可恢复。');
  if (!ok) return;
  await withButtonBusy(btn, '重置中…', async () => {
    try {
      await requestSource(t.source, 'score/tables/' + id + '/ops', { method: 'POST', body: { op: 'reset' } });
      toast('已重置');
      await refreshManage();
    } catch (e) {
      toast((e && e.message) || '重置失败', true);
    }
  });
}

async function deleteTable(id, source, btn) {
  const t = findTable(id, source);
  if (!t) return;
  const ok = window.confirm('确定要删除积分表「' + t.name + '」吗？\n'
    + '它的全部积分与历史记录会一并删除，绑定的名单不受影响。');
  if (!ok) return;
  await withButtonBusy(btn, '删除中…', async () => {
    try {
      await requestSource(t.source, 'score/tables/' + id, { method: 'DELETE' });
      toast('已删除');
      await refreshManage();
    } catch (e) {
      toast((e && e.message) || '删除失败', true);
    }
  });
}

/* ============ 归档历史 ============ */

function openArchives(id, source) {
  const src = normalizeSource(source);
  const t = findTable(id, src);
  if (!t) return;
  archivesTableId = Number(id);
  archivesSource = src;
  refs.archivesTitle.textContent = '归档历史 · ' + (t.name || '');
  refs.archivesList.innerHTML = '<div class="empty-tip manage-loading">加载归档中…</div>';
  refs.archivesOverlay.classList.add('show');
  loadArchives();
}

function closeArchives() {
  if (refs.archivesOverlay) refs.archivesOverlay.classList.remove('show');
  archivesTableId = null;
}

async function loadArchives() {
  if (!archivesTableId) return;
  const tableId = archivesTableId;
  const source = archivesSource;
  try {
    const data = await requestSource(source, 'score/tables/' + tableId + '/archives');
    if (tableId !== archivesTableId || source !== archivesSource) return;
    const list = data.archives || [];
    if (!list.length) {
      refs.archivesList.innerHTML = '<div class="empty-tip">暂无归档记录，点击「手动归档」即可把当前周期快照存进这里。</div>';
      return;
    }
    refs.archivesList.innerHTML = list.map((a) => {
      const when = a.archived_at ? new Date(a.archived_at).toLocaleString() : '';
      return '<div class="archive-item">'
        + '<div class="ai-head"><span class="ai-title">' + escapeHtml(a.label || '归档') + '</span>'
        +   '<span class="ai-time">' + escapeHtml(when) + '</span></div>'
        + '<div class="ai-meta"><span>' + (a.student_count || 0) + ' 人</span>'
        +   '<span>加分 <b class="pos">+' + (a.total_add || 0) + '</b> · 扣分 <b class="neg">−' + (a.total_deduct || 0) + '</b></span></div>'
        + '<div class="ai-actions"><button class="m-btn primary" type="button" data-branch-id="' + a.id + '">分支新表</button></div>'
        + '</div>';
    }).join('');
  } catch (e) {
    refs.archivesList.innerHTML = '<div class="empty-tip">加载归档失败：' + escapeHtml((e && e.message) || '') + '</div>';
  }
}

async function branchFromArchive(archiveId, btn) {
  if (!archivesTableId) return;
  const raw = window.prompt('请输入新积分表名称：', '新积分表');
  if (raw == null) return;
  const name = raw.trim();
  if (!name) return;
  const tableId = archivesTableId;
  const source = archivesSource;
  await withButtonBusy(btn, '分支中…', async () => {
    try {
      await requestSource(source, 'score/tables/' + tableId + '/ops', {
        method: 'POST',
        body: { op: 'branch', archive_id: archiveId, name: name },
      });
      closeArchives();
      toast('已创建分支积分表');
      await refreshManage();
    } catch (e) {
      toast((e && e.message) || '分支失败', true);
    }
  });
}
