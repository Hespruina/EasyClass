/* ==========================================================================
 * 易排座 · 桌面端（EasyClassDesktop）适配
 *   · await ECDesktop.ready 后再决定本地 / 云端流程；
 *   · 本地模式：在应用内嵌「本地座位表管理」视图（对齐 EasyCore 控制台座位表）。
 *     所有 /easycore/api/* 请求由 desktop.js 自动改写为 /local-api/*，
 *     所以这里继续复用 api.js 的请求封装即可；
 *   · 云端模式：无座位表时不再跳转页面，调用 ECDesktop.openConsole('seats')
 *     并在窗口内展示「已在管理控制台打开座位表列表」的占位提示。
 * ========================================================================== */

import {
  DESKTOP, setDeskMode, isDesktopLocal, isDesktopCloud
} from './state.js';
import { apiGet, apiPost, apiPut, apiDelete } from './api.js';
import { escapeHtml, hideNotice, showNotice, toast } from './ui.js';

  const MAX_SEAT_CHARTS_PER_USER = 50;

  let hooks = { openChart: null };

  /* ---------- DOM 引用（index.html 中的本地管理视图与弹窗） ---------- */
  let managerEl = null;
  let bodyEl = null;
  let countEl = null;
  let tipEl = null;
  let modalEl = null;
  let modalPanel = null;

  let managerCharts = [];
  let managerLists = [];
  let activeList = null;
  let modalContext = null;      // { mode: 'create' } | { mode: 'edit', chartId }
  let cloudPlaceholderShown = false;
  let listRefreshTimer = null;

  /* ================================================================
   *  桌面环境初始化
   * ================================================================ */

  export async function awaitDesktopReady() {
    if (!DESKTOP) return '';
    let mode = 'cloud';
    try { mode = await DESKTOP.ready; } catch (e) { mode = 'cloud'; }
    if (mode !== 'local' && mode !== 'cloud') {
      mode = (typeof DESKTOP.isLocal === 'function' && DESKTOP.isLocal()) ? 'local' : 'cloud';
    }
    setDeskMode(mode === 'local' ? 'local' : 'cloud');
    return mode;
  }

  export function openConsoleDesktop() {
    if (!DESKTOP) return null;
    try {
      return DESKTOP.openConsole('seats');
    } catch (e) {
      return null;
    }
  }

  export function initDesktopIntegration(nextHooks) {
    if (nextHooks) hooks = Object.assign({}, hooks, nextHooks);
    if (!DESKTOP) return;
    ensureRefs();

    const manageListsBtn = document.getElementById('dmManageListsBtn');
    if (manageListsBtn) manageListsBtn.addEventListener('click', openLocalListsManager);
    const refreshBtn = document.getElementById('dmRefreshBtn');
    if (refreshBtn) refreshBtn.addEventListener('click', () => { reloadManager(); });
    const createBtn = document.getElementById('dmCreateBtn');
    if (createBtn) createBtn.addEventListener('click', () => { openCreateModal(); });
    if (bodyEl) bodyEl.addEventListener('click', onManagerBodyClick);

    if (modalEl) {
      modalEl.addEventListener('click', e => {
        if (e.target === modalEl) closeModal();
      });
    }
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && modalEl && !modalEl.hidden) closeModal();
    }, true);

    // 本地名单管理窗口选中名单后刷新（两个入口都挂上，做一次防抖合并）
    window.addEventListener('ec-local-list-selected', onLocalListEvent);
    if (typeof DESKTOP.onLocalListSelected === 'function') {
      DESKTOP.onLocalListSelected(list => onLocalListEvent(list));
    }
  }

  function ensureRefs() {
    if (managerEl) return;
    managerEl = document.getElementById('dmView');
    bodyEl = document.getElementById('dmBody');
    countEl = document.getElementById('dmCount');
    tipEl = document.getElementById('dmTip');
    modalEl = document.getElementById('dmModal');
    modalPanel = document.getElementById('dmModalPanel');
  }

  /* ================================================================
   *  云端模式占位（桌面端不跳出应用窗口）
   * ================================================================ */

  export function showCloudPlaceholder(autoOpen) {
    if (!isDesktopCloud()) return;
    cloudPlaceholderShown = true;
    if (autoOpen !== false) openConsoleDesktop();
    showNotice('已在管理控制台打开座位表列表',
      '请在管理控制台的「座位表」页创建或选择座位表，再点「编辑」或「排座位」，座位表就会在本窗口中打开。'
      + '<br>如果控制台窗口被关闭，可以点下面的按钮重新打开。',
      true, '重新打开管理控制台');
  }

  export function isCloudPlaceholderShown() { return cloudPlaceholderShown; }

  export function clearCloudPlaceholder() { cloudPlaceholderShown = false; }

  /* ================================================================
   *  本地管理视图：显示 / 隐藏 / 刷新
   * ================================================================ */

  export async function showLocalManager() {
    if (!isDesktopLocal()) return;
    ensureRefs();
    closeModal();
    cloudPlaceholderShown = false;
    if (managerEl) managerEl.hidden = false;
    document.body.classList.add('dm-active');
    hideNotice();
    await reloadManager();
  }

  export function hideLocalManager() {
    ensureRefs();
    if (managerEl) managerEl.hidden = true;
    document.body.classList.remove('dm-active');
    closeModal();
  }

  export function isLocalManagerVisible() {
    ensureRefs();
    return !!(managerEl && !managerEl.hidden);
  }

  async function reloadManager() {
    ensureRefs();
    if (tipEl) { tipEl.textContent = ''; tipEl.classList.remove('warn'); }
    if (countEl) countEl.textContent = '';
    if (bodyEl && managerEl && !managerEl.hidden) {
      bodyEl.innerHTML = '<div class="dm-state"><div class="spinner"></div><p>加载本地座位表…</p></div>';
    }
    let chartsErr = null;
    try {
      const data = await apiGet('/seat-charts');
      managerCharts = Array.isArray(data && data.seat_charts) ? data.seat_charts : [];
    } catch (err) {
      chartsErr = err;
      managerCharts = [];
    }
    try { managerLists = await fetchLocalLists(); } catch (e) { managerLists = []; }
    await loadActiveList();
    if (chartsErr) {
      renderManagerError(chartsErr.message || '加载失败，请稍后重试');
      return;
    }
    renderManager();
  }

  async function loadActiveList() {
    if (!DESKTOP || typeof DESKTOP.getActiveLocalList !== 'function') return null;
    try {
      const list = await DESKTOP.getActiveLocalList();
      if (list && list.id !== undefined) activeList = list;
    } catch (e) { /* 忽略：没有激活名单时仍可手动选择 */ }
    return activeList;
  }

  async function fetchLocalLists() {
    let raw = null;
    try {
      const data = await apiGet('/lists');
      if (data && Array.isArray(data.lists)) raw = data.lists;
    } catch (e) { raw = null; }
    if (!raw) {
      try {
        const data = await apiGet('/cloud-lists/list');
        if (data && Array.isArray(data.lists)) raw = data.lists;
      } catch (e) { raw = raw || []; }
    }
    return (raw || []).map(normalizeList).filter(l => l.id > 0);
  }

  function normalizeList(l) {
    const rawId = l && l.id !== undefined && l.id !== null
      ? l.id : (l && l.list_id !== undefined ? l.list_id : 0);
    const id = parseInt(rawId, 10) || 0;
    const rawCount = l && l.item_count !== undefined && l.item_count !== null
      ? l.item_count : (l && l.count !== undefined ? l.count : 0);
    return {
      id: id,
      name: (l && l.name) || '',
      item_count: Number(rawCount) || 0
    };
  }

  /* ================================================================
   *  本地管理视图：渲染
   * ================================================================ */

  function chartStatus(c) {
    const seatN = Number(c.seat_count) || 0;
    const itemN = Number(c.list_item_count) || 0;
    const allowEmpty = c.allow_empty !== false;
    if (!c.has_layout) return { cls: 'empty', text: '未设定格局' };
    if (seatN < itemN) {
      return { cls: 'warn', text: '座位不够（座位 ' + seatN + ' / 名单 ' + itemN + '）' };
    }
    if (!allowEmpty && seatN !== itemN) {
      return { cls: 'warn', text: '仅满座模式下座位数必须等于名单人数（座位 ' + seatN + ' / 名单 ' + itemN + '）' };
    }
    const empty = seatN - itemN;
    return {
      cls: 'ok',
      text: '已设定格局（座位 ' + seatN + ' 个' + (empty > 0 ? '，含 ' + empty + ' 个空座' : '') + '）'
    };
  }

  function formatTime(dateStr) {
    if (!dateStr) return '未知';
    const date = new Date(dateStr);
    if (isNaN(date.getTime())) return '未知';
    const now = new Date();
    const diff = now - date;
    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);
    if (minutes < 1) return '刚刚';
    if (minutes < 60) return minutes + ' 分钟前';
    if (hours < 24) return hours + ' 小时前';
    if (days < 7) return days + ' 天前';
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return m + '-' + d;
  }

  function escAttr(text) {
    return String(text == null ? '' : text).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function renderManagerError(msg) {
    ensureRefs();
    if (countEl) countEl.textContent = '';
    if (!bodyEl) return;
    bodyEl.innerHTML = '<div class="dm-empty">'
      + '<h3>加载失败</h3>'
      + '<p>' + escapeHtml(msg || '请稍后重试') + '</p>'
      + '<div class="dm-empty-actions">'
      + '<button type="button" class="rb-btn primary" data-act="retry">重新加载</button>'
      + '<button type="button" class="rb-btn" data-act="manage-lists">管理本地名单</button>'
      + '</div>'
      + '</div>';
  }

  function renderManager() {
    ensureRefs();
    if (!bodyEl) return;
    if (countEl) countEl.textContent = '共 ' + managerCharts.length + ' 个座位表';
    if (!managerCharts.length) {
      const canCreate = managerLists.length > 0;
      bodyEl.innerHTML = '<div class="dm-empty">'
        + '<div class="dm-empty-icon">'
        + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">'
        + '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/><path d="M8 14h3"/><path d="M13 14h3"/><path d="M8 17h3"/>'
        + '</svg></div>'
        + '<h3>暂无本地座位表</h3>'
        + '<p>创建一个座位表，再把它和某份本地名单绑定起来；数据保存在本机，离线也能使用。</p>'
        + '<div class="dm-empty-actions">'
        + (canCreate ? '' : '<button type="button" class="rb-btn" data-act="manage-lists">管理本地名单</button>')
        + '<button type="button" class="rb-btn primary big" data-act="create"><span class="rb-txt">新建座位表</span></button>'
        + '</div>'
        + '</div>';
      return;
    }

    let html = '<div class="dm-tip-line">本地名单变动后可点右上角「刷新」；座位表数据与本机名单绑定，不会影响云端。</div>';
    html += '<div class="dm-grid">';
    managerCharts.forEach((c, index) => {
      const id = parseInt(c.chart_id, 10) || 0;
      const st = chartStatus(c);
      const listName = c.list_name || '（名单已失效）';
      const arranged = c.arranged_at ? formatTime(c.arranged_at) : '尚未排座';
      const allowEmpty = c.allow_empty !== false;
      html += '<div class="dm-card" style="animation-delay:' + (index * 0.04) + 's">'
        + '<div class="dm-card-title">' + escapeHtml(c.name || '未命名座位表') + '</div>'
        + '<div class="dm-card-meta">'
        +   '<span title="该座位表绑定的本地名单">名单：<b>' + escapeHtml(listName) + '</b>（' + (Number(c.list_item_count) || 0) + ' 人）</span>'
        +   '<span title="最近一次排座时间">最近排座：<b>' + escapeHtml(arranged) + '</b></span>'
        +   '<span class="dm-status ' + st.cls + '">' + escapeHtml(st.text) + '</span>'
        + '</div>'
        + '<div class="dm-card-tools">'
        +   '<button type="button" class="dm-allow' + (allowEmpty ? ' on' : '') + '" data-act="allow" data-id="' + id + '"'
        +     ' title="点击切换：座位数是否允许多于名单人数">' + (allowEmpty ? '允许空座' : '仅满座') + '</button>'
        + '</div>'
        + '<div class="dm-card-actions">'
        +   '<button type="button" class="rb-btn primary dm-btn" data-act="edit" data-id="' + id + '" title="进入易排座设定座位格局与小组">编辑格局</button>'
        +   '<button type="button" class="rb-btn dm-btn" data-act="arrange" data-id="' + id + '" title="进入易排座排座位">排座位</button>'
        + '</div>'
        + '<div class="dm-card-actions">'
        +   '<button type="button" class="rb-btn dm-btn" data-act="info" data-id="' + id + '" title="修改名称、换绑名单或切换允许空座">改名 / 换绑名单</button>'
        +   '<button type="button" class="rb-btn dm-btn dm-danger" data-act="delete" data-id="' + id + '">删除</button>'
        + '</div>'
        + '</div>';
    });
    html += '</div>';
    bodyEl.innerHTML = html;
  }

  /* ================================================================
   *  本地管理视图：操作
   * ================================================================ */

  async function onManagerBodyClick(e) {
    const btn = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
    if (!btn || btn.disabled) return;
    const act = btn.getAttribute('data-act');
    if (act === 'create') { openCreateModal(); return; }
    if (act === 'retry') { await reloadManager(); return; }
    if (act === 'manage-lists') { openLocalListsManager(); return; }
    const id = parseInt(btn.getAttribute('data-id') || '0', 10) || 0;
    if (!id) return;
    if (act === 'edit') { openChartFromManager(id, true); return; }
    if (act === 'arrange') { openChartFromManager(id, false); return; }
    if (act === 'info') { openEditModal(id); return; }
    if (act === 'delete') { await deleteChart(id, btn); return; }
    if (act === 'allow') { await toggleAllowEmpty(id, btn); return; }
  }

  function openChartFromManager(chartId, edit) {
    hideLocalManager();
    if (hooks && typeof hooks.openChart === 'function') {
      return hooks.openChart(chartId, !!edit);
    }
    return null;
  }

  function openLocalListsManager() {
    if (!DESKTOP) return;
    try {
      if (typeof DESKTOP.openLocalLists === 'function') DESKTOP.openLocalLists();
    } catch (e) { /* 忽略 */ }
  }

  async function deleteChart(chartId, btn) {
    const c = managerCharts.find(x => Number(x.chart_id) === Number(chartId));
    if (!c) return;
    const ok = window.confirm('确定要删除座位表「' + (c.name || '') + '」吗？\n'
      + '它的座位格局与排座结果会一并删除，绑定的名单不受影响。');
    if (!ok) return;
    if (btn) btn.disabled = true;
    try {
      await apiDelete('/seat-charts/' + chartId);
      toast('已删除座位表「' + (c.name || '') + '」');
      await reloadManager();
    } catch (err) {
      toast(err.message || '删除失败', true);
      if (btn) btn.disabled = false;
    }
  }

  async function toggleAllowEmpty(chartId, btn) {
    const c = managerCharts.find(x => Number(x.chart_id) === Number(chartId));
    if (!c || (btn && btn.disabled)) return;
    const next = !(c.allow_empty !== false);
    if (btn) btn.disabled = true;
    try {
      const data = await apiPut('/seat-charts/' + chartId, { allow_empty: next });
      await reloadManager();
      if (!next && data && data.layout_matches_list === false) {
        window.alert('已改为「仅满座」。当前格局有 ' + (data.seat_count || 0)
          + ' 个座位、名单 ' + (data.list_item_count || 0) + ' 人，'
          + '需要把多出来的座位删掉（或重新开启「允许空座」）才能保存格局。');
      } else {
        toast(next ? '已允许空座：座位数可以多于名单人数' : '已改为「仅满座」');
      }
    } catch (err) {
      toast(err.message || '切换失败', true);
      if (btn) btn.disabled = false;
    }
  }

  /* ================================================================
   *  新建 / 编辑弹窗
   * ================================================================ */

  function modalHeader(title) {
    return '<div class="dm-modal-head">'
      + '<h3>' + escapeHtml(title) + '</h3>'
      + '<button type="button" class="dm-modal-close" data-modal-close aria-label="关闭">×</button>'
      + '</div>';
  }

  function openModal(html) {
    ensureRefs();
    if (!modalEl || !modalPanel) return;
    modalPanel.innerHTML = html;
    modalEl.hidden = false;
    document.body.classList.add('dm-modal-open');
    modalPanel.querySelectorAll('[data-modal-close]').forEach(el => {
      el.addEventListener('click', closeModal);
    });
    const focusEl = modalPanel.querySelector('input, select');
    if (focusEl) setTimeout(() => { try { focusEl.focus(); } catch (e) { /* 忽略 */ } }, 30);
  }

  export function closeModal() {
    ensureRefs();
    modalContext = null;
    if (modalEl) modalEl.hidden = true;
    document.body.classList.remove('dm-modal-open');
    if (modalPanel) modalPanel.innerHTML = '';
  }

  function setModalError(msg) {
    if (!modalPanel) return;
    const el = modalPanel.querySelector('#dmError');
    if (el) {
      el.textContent = msg || '';
      el.classList.toggle('show', !!msg);
    } else if (msg) {
      toast(msg, true);
    }
  }

  function listOptionsHtml(selectedId) {
    if (!managerLists.length) return '<option value="">（暂无本地名单）</option>';
    return managerLists.map(l =>
      '<option value="' + l.id + '"' + (Number(selectedId) === l.id ? ' selected' : '') + '>'
      + escapeHtml(l.name) + '（' + l.item_count + ' 人）</option>'
    ).join('');
  }

  async function openCreateModal() {
    if (managerCharts.length >= MAX_SEAT_CHARTS_PER_USER) {
      window.alert('座位表数量已达上限 (' + MAX_SEAT_CHARTS_PER_USER + ')');
      return;
    }
    try { managerLists = await fetchLocalLists(); } catch (e) { /* 保留旧列表 */ }
    await loadActiveList();
    modalContext = { mode: 'create' };
    renderCreateModal();
  }

  function renderCreateModal(draft) {
    const d = draft || null;
    let defaultId = 0;
    if (d && d.listId) defaultId = d.listId;
    else if (activeList && activeList.id && managerLists.some(l => l.id === Number(activeList.id))) {
      defaultId = Number(activeList.id);
    } else if (managerLists.length) {
      defaultId = managerLists[0].id;
    }
    const allowChecked = d ? !!d.allowEmpty : true;
    const html = modalHeader('新建座位表')
      + '<form id="dmForm" class="dm-form" autocomplete="off">'
      + '<label class="dm-label" for="dmNameInput">座位表名称</label>'
      + '<input type="text" id="dmNameInput" class="dm-input" maxlength="30" placeholder="如：三年二班 · 期中座位" value="' + escAttr(d ? d.name : '') + '">'
      + '<label class="dm-label" for="dmListSelect">使用的本地名单</label>'
      + '<select id="dmListSelect" class="dm-input">' + listOptionsHtml(defaultId) + '</select>'
      + '<label class="dm-check" for="dmAllowEmpty">'
      +   '<input type="checkbox" id="dmAllowEmpty"' + (allowChecked ? ' checked' : '') + '>'
      +   '<span>允许空座<em>座位数可以多于名单人数，多出来的座位留空；关掉则必须正好排满</em></span>'
      + '</label>'
      + '<div class="dm-note" id="dmNote"></div>'
      + '<div class="dm-note dm-error" id="dmError"></div>'
      + '<div class="dm-modal-foot">'
      +   '<button type="button" class="rb-btn" id="dmOpenListsBtn">管理本地名单</button>'
      +   '<span class="dm-foot-spacer"></span>'
      +   '<button type="button" class="rb-btn" data-modal-close>取消</button>'
      +   '<button type="submit" class="rb-btn primary" id="dmSubmitBtn">创建</button>'
      + '</div>'
      + '</form>';
    openModal(html);
    const form = modalPanel.querySelector('#dmForm');
    const listSel = modalPanel.querySelector('#dmListSelect');
    const allowBox = modalPanel.querySelector('#dmAllowEmpty');
    if (listSel) listSel.addEventListener('change', updateCreateNote);
    if (allowBox) allowBox.addEventListener('change', updateCreateNote);
    const openLists = modalPanel.querySelector('#dmOpenListsBtn');
    if (openLists) openLists.addEventListener('click', openLocalListsManager);
    if (form) form.addEventListener('submit', onCreateSubmit);
    updateCreateNote();
  }

  function updateCreateNote() {
    if (!modalPanel) return;
    const note = modalPanel.querySelector('#dmNote');
    const submit = modalPanel.querySelector('#dmSubmitBtn');
    const listSel = modalPanel.querySelector('#dmListSelect');
    const allowBox = modalPanel.querySelector('#dmAllowEmpty');
    if (!note || !submit || !listSel) return;
    const listId = parseInt(listSel.value, 10) || 0;
    const list = managerLists.find(l => l.id === listId);
    note.classList.remove('warn');
    if (!list) {
      note.textContent = '还没有可用的本地名单，请先点击「管理本地名单」创建名单并添加学生。';
      note.classList.add('warn');
      submit.disabled = true;
      return;
    }
    if ((list.item_count || 0) === 0) {
      note.textContent = '该名单还没有学生，请先往名单里添加学生再创建座位表。';
      note.classList.add('warn');
      submit.disabled = true;
      return;
    }
    const allow = allowBox ? allowBox.checked : true;
    note.textContent = allow
      ? '该名单共 ' + list.item_count + ' 人：至少摆放 ' + list.item_count + ' 个座位即可保存，多出来的座位算空座。'
      : '该名单共 ' + list.item_count + ' 人：设定格局时必须摆放正好 ' + list.item_count + ' 个座位才能保存。';
    submit.disabled = false;
  }

  async function onCreateSubmit(e) {
    e.preventDefault();
    if (!modalPanel) return;
    const nameEl = modalPanel.querySelector('#dmNameInput');
    const listEl = modalPanel.querySelector('#dmListSelect');
    const allowEl = modalPanel.querySelector('#dmAllowEmpty');
    const submit = modalPanel.querySelector('#dmSubmitBtn');
    if (submit && submit.disabled) return;
    const name = (nameEl ? nameEl.value : '').trim();
    if (!name) { setModalError('请输入座位表名称'); return; }
    const listId = parseInt(listEl ? listEl.value : '0', 10) || 0;
    if (!listId) { setModalError('请选择要使用的名单'); return; }
    const list = managerLists.find(l => l.id === listId);
    if (list && (list.item_count || 0) === 0) {
      setModalError('该名单还没有学生，请先往名单里添加学生再创建座位表。');
      return;
    }
    const allowEmpty = allowEl ? !!allowEl.checked : true;
    setModalError('');
    if (submit) { submit.disabled = true; submit.textContent = '创建中…'; }
    try {
      const data = await apiPost('/seat-charts', { name: name, list_id: listId, allow_empty: allowEmpty });
      const created = data && data.seat_chart ? data.seat_chart : null;
      const createdId = created ? (parseInt(created.chart_id, 10) || 0) : 0;
      closeModal();
      await reloadManager();
      toast('座位表「' + name + '」已创建');
      if (window.confirm('座位表「' + name + '」已创建。\n是否现在去设定座位格局？')) {
        if (createdId) openChartFromManager(createdId, true);
      }
    } catch (err) {
      if (submit) { submit.disabled = false; submit.textContent = '创建'; }
      setModalError(err.message || '创建失败');
    }
  }

  async function openEditModal(chartId) {
    try { managerLists = await fetchLocalLists(); } catch (e) { /* 保留旧列表 */ }
    modalContext = { mode: 'edit', chartId: chartId };
    renderEditModal(chartId, null);
  }

  function renderEditModal(chartId, draft) {
    const c = managerCharts.find(x => Number(x.chart_id) === Number(chartId));
    if (!c) { closeModal(); return; }
    const nameVal = draft ? draft.name : (c.name || '');
    const listId = draft ? draft.listId : (parseInt(c.list_id, 10) || 0);
    const allowChecked = draft ? !!draft.allowEmpty : (c.allow_empty !== false);
    let optsHtml = '';
    if (listId && !managerLists.some(l => l.id === listId)) {
      // 当前绑定的名单不在列表里（例如已被删除）时保留占位，避免静默改绑
      optsHtml += '<option value="' + listId + '" selected>'
        + escapeHtml(c.list_name || ('名单 #' + listId)) + '（' + (Number(c.list_item_count) || 0) + ' 人）</option>';
    }
    optsHtml += listOptionsHtml(listId);
    const html = modalHeader('编辑座位表')
      + '<form id="dmForm" class="dm-form" autocomplete="off">'
      + '<label class="dm-label" for="dmNameInput">座位表名称</label>'
      + '<input type="text" id="dmNameInput" class="dm-input" maxlength="30" value="' + escAttr(nameVal) + '">'
      + '<label class="dm-label" for="dmListSelect">绑定的本地名单</label>'
      + '<select id="dmListSelect" class="dm-input">' + optsHtml + '</select>'
      + '<div class="dm-note">换绑后这张座位表改用另一份名单：人数不能超过现有座位数（坐不下会被拒绝），排座结果里不在新名单上的同学会被清掉，格局不变。</div>'
      + '<label class="dm-check" for="dmAllowEmpty">'
      +   '<input type="checkbox" id="dmAllowEmpty"' + (allowChecked ? ' checked' : '') + '>'
      +   '<span>允许空座<em>座位数可以多于名单人数，多出来的座位留空；关掉则必须正好排满</em></span>'
      + '</label>'
      + '<div class="dm-note dm-error" id="dmError"></div>'
      + '<div class="dm-modal-foot">'
      +   '<span class="dm-foot-spacer"></span>'
      +   '<button type="button" class="rb-btn" data-modal-close>取消</button>'
      +   '<button type="submit" class="rb-btn primary" id="dmSubmitBtn">保存</button>'
      + '</div>'
      + '</form>';
    openModal(html);
    const form = modalPanel.querySelector('#dmForm');
    if (form) form.addEventListener('submit', onEditSubmit);
  }

  async function onEditSubmit(e) {
    e.preventDefault();
    if (!modalPanel || !modalContext) return;
    const chartId = modalContext.chartId;
    const c = managerCharts.find(x => Number(x.chart_id) === Number(chartId));
    if (!c) { closeModal(); return; }
    const nameEl = modalPanel.querySelector('#dmNameInput');
    const listEl = modalPanel.querySelector('#dmListSelect');
    const allowEl = modalPanel.querySelector('#dmAllowEmpty');
    const submit = modalPanel.querySelector('#dmSubmitBtn');
    const name = (nameEl ? nameEl.value : '').trim();
    if (!name) { setModalError('请输入座位表名称'); return; }
    const listId = parseInt(listEl ? listEl.value : '0', 10) || 0;
    if (!listId) { setModalError('请选择要绑定的名单'); return; }

    const origName = String(c.name || '').trim();
    const origListId = parseInt(c.list_id, 10) || 0;
    const origAllow = c.allow_empty !== false;
    const allowEmpty = allowEl ? !!allowEl.checked : origAllow;
    const changedName = name !== origName;
    const changedList = listId !== origListId;
    const changedAllow = allowEmpty !== origAllow;
    if (!changedName && !changedList && !changedAllow) { closeModal(); return; }

    setModalError('');
    if (submit) { submit.disabled = true; submit.textContent = '保存中…'; }
    let allowWarn = '';
    try {
      // 按控制台同样的字段逐个 PUT，确保每项校验错误都能单独反馈
      if (changedName) await apiPut('/seat-charts/' + c.chart_id, { name: name });
      if (changedList) await apiPut('/seat-charts/' + c.chart_id, { list_id: listId });
      if (changedAllow) {
        const data = await apiPut('/seat-charts/' + c.chart_id, { allow_empty: allowEmpty });
        if (!allowEmpty && data && data.layout_matches_list === false) {
          allowWarn = '已改为「仅满座」。当前格局有 ' + (data.seat_count || 0)
            + ' 个座位、名单 ' + (data.list_item_count || 0) + ' 人，'
            + '需要把多出来的座位删掉（或重新开启「允许空座」）才能保存格局。';
        }
      }
      closeModal();
      await reloadManager();
      toast('已保存座位表修改');
      if (allowWarn) window.alert(allowWarn);
    } catch (err) {
      // 中途某项失败时，前面的修改可能已写入，同步一次本地列表数据再提示
      try {
        const d = await apiGet('/seat-charts');
        if (d && Array.isArray(d.seat_charts)) managerCharts = d.seat_charts;
      } catch (e2) { /* 忽略 */ }
      if (submit) { submit.disabled = false; submit.textContent = '保存'; }
      setModalError(err.message || '保存失败');
    }
  }

  /* ================================================================
   *  本地名单选择事件：刷新名单与弹窗选项
   * ================================================================ */

  function onLocalListEvent(payload) {
    const list = payload && payload.detail ? payload.detail : payload;
    if (list && list.id !== undefined) activeList = list;
    if (listRefreshTimer) clearTimeout(listRefreshTimer);
    listRefreshTimer = setTimeout(async () => {
      listRefreshTimer = null;
      if (!DESKTOP) return;
      await loadActiveList();
      try { managerLists = await fetchLocalLists(); } catch (e) { /* 忽略 */ }
      if (modalContext) {
        // 弹窗打开时保留用户已填内容，只刷新名单选项
        if (modalContext.mode === 'create' && modalPanel) {
          const nameEl = modalPanel.querySelector('#dmNameInput');
          const listEl = modalPanel.querySelector('#dmListSelect');
          const allowEl = modalPanel.querySelector('#dmAllowEmpty');
          renderCreateModal({
            name: nameEl ? nameEl.value : '',
            listId: listEl ? (parseInt(listEl.value, 10) || 0) : 0,
            allowEmpty: allowEl ? allowEl.checked : true
          });
        } else if (modalContext.mode === 'edit' && modalPanel) {
          const chartId = modalContext.chartId;
          const nameEl = modalPanel.querySelector('#dmNameInput');
          const listEl = modalPanel.querySelector('#dmListSelect');
          const allowEl = modalPanel.querySelector('#dmAllowEmpty');
          renderEditModal(chartId, {
            name: nameEl ? nameEl.value : '',
            listId: listEl ? (parseInt(listEl.value, 10) || 0) : 0,
            allowEmpty: allowEl ? allowEl.checked : true
          });
        }
      }
      if (isLocalManagerVisible()) {
        try {
          const d = await apiGet('/seat-charts');
          if (d && Array.isArray(d.seat_charts)) managerCharts = d.seat_charts;
        } catch (e) { /* 忽略 */ }
        renderManager();
      }
    }, 80);
  }

