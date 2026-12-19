// 易积分 · 本地模式积分表管理（对齐 EasyCore 控制台「积分表」管理能力）
import { apiGet, apiPost, apiPut, apiDelete } from './api.js';
import { toast, escapeHtml } from './ui.js';

const MAX_SCORE_TABLES = 50;

let refs = {};
let onOpenTable = null;
let tables = [];
let lists = [];
let groupPackages = [];
let activeListId = null;
let editingId = null;
let archivesTableId = null;
let listRefreshTimer = null;
let inited = false;
let formSubmitBusy = false;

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
  }
  window.addEventListener('ec-local-list-selected', (e) => {
    handleLocalListSelected(e && e.detail);
  });
}

function bindEvents() {
  if (refs.refreshBtn) refs.refreshBtn.addEventListener('click', () => refreshManage());
  if (refs.listsBtn) refs.listsBtn.addEventListener('click', openLocalLists);
  if (refs.listManageBtn) refs.listManageBtn.addEventListener('click', openLocalLists);
  if (refs.createBtn) refs.createBtn.addEventListener('click', () => openForm(null));

  if (refs.list) {
    refs.list.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      if (action === 'create') { openForm(null); return; }
      const id = parseInt(btn.dataset.id, 10);
      if (!id) return;
      if (action === 'open') { if (onOpenTable) onOpenTable(id); }
      else if (action === 'edit') openForm(id);
      else if (action === 'archives') openArchives(id);
      else if (action === 'archive') archiveTable(id, btn);
      else if (action === 'reset') resetTable(id, btn);
      else if (action === 'delete') deleteTable(id, btn);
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
  if (refs.listSelect) {
    refs.listSelect.addEventListener('change', () => {
      updateFormNote();
      renderGroupOptions();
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
  if (listRefreshTimer) clearTimeout(listRefreshTimer);
  listRefreshTimer = setTimeout(async () => {
    listRefreshTimer = null;
    try {
      await loadLists();
      if (refs.list) renderTables();
      if (refs.formOverlay && refs.formOverlay.classList.contains('show') && !formSubmitBusy) {
        const cur = editingId ? findTable(editingId) : null;
        const curListVal = parseInt(refs.listSelect.value, 10);
        if (editingId) {
          renderListOptions(Number.isFinite(curListVal) ? curListVal : (cur ? cur.list_id : activeListId), cur ? cur.list_id : null);
        } else {
          renderListOptions(activeListId);
        }
        const keepGroup = refs.groupSelect ? refs.groupSelect.value : '';
        if (keepGroup) {
          const parts = keepGroup.split(':');
          renderGroupOptions(parts[0], parseInt(parts[1], 10) || null);
        } else {
          renderGroupOptions();
        }
        updateFormNote();
      }
    } catch (e) { /* 静默 */ }
  }, 0);
}

/* ============ 数据加载 ============ */

async function loadLists() {
  try {
    const data = await apiGet('/easycore/api/lists');
    lists = (data.lists || [])
      .map((l) => ({
        id: Number(l.id),
        name: l.name || '',
        item_count: Number(l.item_count) || 0,
      }))
      .filter((l) => Number.isFinite(l.id) && l.id > 0);
  } catch (e) {
    lists = [];
  }
  if (window.ECDesktop && typeof window.ECDesktop.getActiveLocalList === 'function') {
    try {
      const active = await window.ECDesktop.getActiveLocalList();
      if (active && active.id != null) {
        const id = Number(active.id);
        if (Number.isFinite(id) && id > 0) activeListId = id;
      }
    } catch (e) { /* 忽略 */ }
  }
  if (activeListId != null && !lists.some((l) => l.id === activeListId)) {
    activeListId = null;
  }
}

async function loadTables() {
  const data = await apiGet('/easycore/api/score/tables');
  tables = data.tables || [];
}

async function loadGroupPackages() {
  try {
    const data = await apiGet('/easycore/api/group-packages');
    groupPackages = Array.isArray(data.packages) ? data.packages : [];
  } catch (e) {
    groupPackages = [];
  }
}

export async function refreshManage() {
  if (!refs.list) return;
  refs.list.innerHTML = '<div class="empty-tip manage-loading">加载积分表中…</div>';
  if (refs.sub) refs.sub.textContent = '正在加载本地数据…';
  try {
    await loadLists();
    await loadTables();
    renderTables();
  } catch (e) {
    refs.list.innerHTML = '<div class="empty-tip">加载失败：' + escapeHtml(e.message || '未知错误') + '</div>';
    if (refs.sub) refs.sub.textContent = '';
    toast(e.message || '加载失败', true);
  }
}

/* ============ 列表渲染 ============ */

function findTable(id) {
  return tables.find((t) => Number(t.id) === Number(id));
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
  if (refs.sub) {
    let sub = '共 ' + tables.length + ' 个本地积分表 · 数据保存在本机';
    const active = lists.find((l) => l.id === activeListId);
    if (active) sub += ' · 当前本地名单：' + active.name;
    refs.sub.textContent = sub;
  }
  if (!tables.length) {
    refs.list.innerHTML = '<div class="manage-empty">'
      + '<div class="me-title">暂无积分表</div>'
      + '<div class="me-desc">创建一个积分表并绑定本地名单后，即可开始加减分。</div>'
      + '<button class="m-btn primary" type="button" data-action="create">新建积分表</button>'
      + '</div>';
    return;
  }
  refs.list.innerHTML = tables.map((t) => {
    const listName = t.list_name || '（名单已失效）';
    const groupTag = (t.group_package_kind && t.group_package_id)
      ? '<span class="mc-tag">按小组分类</span>' : '';
    return '<div class="manage-card">'
      + '<div class="mc-head"><span class="mc-title">' + escapeHtml(t.name || '未命名积分表') + '</span>' + groupTag + '</div>'
      + '<div class="mc-meta">'
      +   '<span>名单：<b>' + escapeHtml(listName) + '</b>（' + (t.item_count || 0) + ' 人）</span>'
      +   '<span>加分 <b class="pos">+' + (t.total_add || 0) + '</b> · 扣分 <b class="neg">−' + (t.total_deduct || 0) + '</b></span>'
      + '</div>'
      + '<div class="mc-meta">'
      +   '<span>抵消：' + escapeHtml(scoreOffsetLabel(t)) + '</span>'
      +   '<span>归档：' + escapeHtml(scoreCycleLabel(t)) + '</span>'
      + '</div>'
      + '<div class="mc-actions">'
      +   '<button class="m-btn primary" type="button" data-action="open" data-id="' + t.id + '">打开</button>'
      +   '<button class="m-btn" type="button" data-action="edit" data-id="' + t.id + '">编辑</button>'
      +   '<button class="m-btn" type="button" data-action="archives" data-id="' + t.id + '">归档历史</button>'
      +   '<button class="m-btn" type="button" data-action="archive" data-id="' + t.id + '">手动归档</button>'
      +   '<button class="m-btn" type="button" data-action="reset" data-id="' + t.id + '">重置</button>'
      +   '<button class="m-btn danger" type="button" data-action="delete" data-id="' + t.id + '">删除</button>'
      + '</div>'
      + '</div>';
  }).join('');
}

/* ============ 新建 / 编辑表单 ============ */

function renderListOptions(selectedId, fallbackId) {
  const sel = refs.listSelect;
  if (!sel) return;
  const opts = lists.slice();
  if (fallbackId != null && !opts.some((l) => l.id === Number(fallbackId))) {
    const t = editingId ? findTable(editingId) : null;
    opts.unshift({
      id: Number(fallbackId),
      name: (t && t.list_name) || ('名单 #' + fallbackId),
      item_count: (t && t.item_count) || 0,
    });
  }
  if (!opts.length) {
    sel.innerHTML = '<option value="">（暂无本地名单）</option>';
    sel.value = '';
    return;
  }
  sel.innerHTML = opts.map((l) => '<option value="' + l.id + '">'
    + escapeHtml(l.name) + '（' + (l.item_count || 0) + ' 人）</option>').join('');
  let want = selectedId != null ? Number(selectedId) : null;
  if (!want || !opts.some((l) => l.id === want)) {
    want = (activeListId != null && opts.some((l) => l.id === activeListId))
      ? activeListId : opts[0].id;
  }
  sel.value = String(want);
}

function groupLabel(pkg) {
  const counts = (pkg.group_count || 0) + ' 组 / ' + (pkg.member_count || 0) + ' 人';
  const suffix = pkg.kind === 'auto' ? ' · 座位表自动' : '';
  return (pkg.name || '未命名小组包') + '（' + counts + '）' + suffix;
}

function renderGroupOptions(boundKind, boundId) {
  const sel = refs.groupSelect;
  if (!sel) return;
  const listId = parseInt(refs.listSelect.value, 10);
  const matched = groupPackages.filter((p) => Number(p.list_id) === listId);
  let html = '<option value="">不按小组分类</option>';
  matched.forEach((p) => {
    const value = p.kind === 'auto'
      ? 'auto:' + p.seat_chart_id
      : 'manual:' + p.package_id;
    html += '<option value="' + escapeHtml(value) + '">' + escapeHtml(groupLabel(p)) + '</option>';
  });
  sel.innerHTML = html;
  const want = (boundKind && boundId) ? boundKind + ':' + boundId : '';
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
  const listId = parseInt(refs.listSelect.value, 10);
  if (editingId) {
    const cur = findTable(editingId);
    if (cur && listId && listId !== Number(cur.list_id)) {
      refs.formNote.textContent = '更换名单后学生按姓名重新对应：仍在名单里的保留积分，新名单多出来的人以初始分加入，'
        + '原名单里不再有的人会被移出（本周期流水一并清除，归档历史不受影响）。'
        + '已绑定的小组分类会随之解除。';
    } else {
      refs.formNote.textContent = '积分表始终跟随所绑定的本地名单：名单增删人这里自动同步，新同学以初始分加入。';
    }
    refs.formNote.classList.remove('warn');
    if (!formSubmitBusy) refs.formSubmit.disabled = false;
    return;
  }
  if (!lists.length) {
    refs.formNote.textContent = '还没有可用的本地名单，请先点击「管理本地名单」创建名单并添加学生。';
    refs.formNote.classList.add('warn');
    refs.formSubmit.disabled = true;
    return;
  }
  const list = lists.find((l) => l.id === listId);
  if (!list) {
    refs.formNote.textContent = '请选择要绑定的本地名单。';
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
  refs.formNote.textContent = '该名单共 ' + list.item_count + ' 人，创建后即为每人建立初始积分；之后名单增删人会同步过来。';
  refs.formNote.classList.remove('warn');
  refs.formSubmit.disabled = false;
}

async function openForm(tableId) {
  const editing = tableId ? Number(tableId) : null;
  if (editing) {
    const cur = findTable(editing);
    if (!cur) { toast('积分表不存在', true); return; }
  } else {
    const ownCount = tables.filter((t) => !t.shared && !t.owner_is_sub).length;
    if (ownCount >= MAX_SCORE_TABLES) {
      toast('积分表数量已达上限 (' + MAX_SCORE_TABLES + ')', true);
      return;
    }
  }
  await Promise.all([loadLists(), loadGroupPackages()]);
  editingId = editing;
  const cur = editingId ? findTable(editingId) : null;
  if (editingId && !cur) { toast('积分表不存在', true); return; }

  refs.formTitle.textContent = editingId ? '编辑积分表' : '创建积分表';
  refs.formSubmit.textContent = editingId ? '保存' : '创建';
  refs.nameInput.value = cur ? (cur.name || '') : '';
  refs.listSelect.disabled = false;
  renderListOptions(cur ? Number(cur.list_id) : activeListId, cur ? cur.list_id : null);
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
  editingId = null;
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

async function submitForm() {
  if (formSubmitBusy) return;
  const name = (refs.nameInput.value || '').trim();
  if (!name) { toast('请输入积分表名称', true); return; }
  const body = {
    name,
    offset_mode: refs.offsetMode.value,
    offset_plus: parseInt(refs.ratioPlus.value, 10) || 1,
    offset_minus: parseInt(refs.ratioMinus.value, 10) || 1,
    archive_cycle: refs.cycle.value,
    archive_days: parseInt(refs.days.value, 10) || 7,
    initial_score: parseInt(refs.initial.value, 10) || 0,
  };
  const pickedListId = parseInt(refs.listSelect.value, 10);
  const pickedGroup = refs.groupSelect ? refs.groupSelect.value : '';
  const targetId = editingId;
  const editingTable = targetId ? findTable(targetId) : null;

  if (!targetId) {
    if (!pickedListId) { toast('请选择要绑定的本地名单', true); return; }
    body.list_id = pickedListId;
    if (pickedGroup) {
      body.group_package_kind = pickedGroup.split(':')[0];
      body.group_package_id = parseInt(pickedGroup.split(':')[1], 10) || null;
    }
  } else {
    if (pickedListId && editingTable && pickedListId !== Number(editingTable.list_id)) {
      body.list_id = pickedListId;
    }
    const curGroup = editingTable && editingTable.group_package_kind && editingTable.group_package_id
      ? editingTable.group_package_kind + ':' + editingTable.group_package_id : '';
    if (pickedGroup !== curGroup) {
      body.group_package_kind = pickedGroup ? pickedGroup.split(':')[0] : null;
      body.group_package_id = pickedGroup ? (parseInt(pickedGroup.split(':')[1], 10) || null) : null;
    }
  }

  formSubmitBusy = true;
  const btn = refs.formSubmit;
  const oldText = btn.textContent;
  btn.disabled = true;
  btn.textContent = targetId ? '保存中…' : '创建中…';
  try {
    if (targetId) {
      await apiPut('/easycore/api/score/tables/' + targetId, body);
    } else {
      await apiPost('/easycore/api/score/tables', body);
    }
    formSubmitBusy = false;
    closeForm();
    toast(targetId ? '已保存' : '已创建');
    await refreshManage();
  } catch (e) {
    toast(e.message || (targetId ? '保存失败' : '创建失败'), true);
  } finally {
    formSubmitBusy = false;
    btn.disabled = false;
    btn.textContent = oldText;
  }
}

/* ============ 归档 / 重置 / 删除 / 分支 ============ */

async function archiveTable(id, btn) {
  const t = findTable(id);
  if (!t) return;
  const ok = window.confirm('确定要立即归档积分表「' + t.name + '」吗？\n'
    + '将把当前数据快照存入归档历史，并清空当前周期积分、所有学生回到初始分，开始新周期（表不停用，可继续加减分）。');
  if (!ok) return;
  await withButtonBusy(btn, '归档中…', async () => {
    try {
      await apiPost('/easycore/api/score/tables/' + id + '/ops', { op: 'archive' });
      toast('已归档');
      await refreshManage();
    } catch (e) {
      toast(e.message || '归档失败', true);
    }
  });
}

async function resetTable(id, btn) {
  const t = findTable(id);
  if (!t) return;
  const ok = window.confirm('确定要重置积分表「' + t.name + '」吗？\n'
    + '将清空全部加减分记录，所有学生回到初始积分。此操作不可恢复。');
  if (!ok) return;
  await withButtonBusy(btn, '重置中…', async () => {
    try {
      await apiPost('/easycore/api/score/tables/' + id + '/ops', { op: 'reset' });
      toast('已重置');
      await refreshManage();
    } catch (e) {
      toast(e.message || '重置失败', true);
    }
  });
}

async function deleteTable(id, btn) {
  const t = findTable(id);
  if (!t) return;
  const ok = window.confirm('确定要删除积分表「' + t.name + '」吗？\n'
    + '它的全部积分与历史记录会一并删除，绑定的名单不受影响。');
  if (!ok) return;
  await withButtonBusy(btn, '删除中…', async () => {
    try {
      await apiDelete('/easycore/api/score/tables/' + id);
      toast('已删除');
      await refreshManage();
    } catch (e) {
      toast(e.message || '删除失败', true);
    }
  });
}

/* ============ 归档历史 ============ */

function openArchives(id) {
  const t = findTable(id);
  if (!t) return;
  archivesTableId = Number(id);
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
  try {
    const data = await apiGet('/easycore/api/score/tables/' + tableId + '/archives');
    if (tableId !== archivesTableId) return;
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
    refs.archivesList.innerHTML = '<div class="empty-tip">加载归档失败：' + escapeHtml(e.message || '') + '</div>';
  }
}

async function branchFromArchive(archiveId, btn) {
  if (!archivesTableId) return;
  const raw = window.prompt('请输入新积分表名称：', '新积分表');
  if (raw == null) return;
  const name = raw.trim();
  if (!name) return;
  const tableId = archivesTableId;
  await withButtonBusy(btn, '分支中…', async () => {
    try {
      await apiPost('/easycore/api/score/tables/' + tableId + '/ops', {
        op: 'branch',
        archive_id: archiveId,
        name,
      });
      closeArchives();
      toast('已创建分支积分表');
      await refreshManage();
    } catch (e) {
      toast(e.message || '分支失败', true);
    }
  });
}
