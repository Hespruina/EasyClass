/* ==========================================================================
 * 易排座 · 桌面端（EasyClassDesktop）适配
 *   · await ECDesktop.ready / cloudReady 后再加载数据；
 *   · 统一座位表管理列表：本地 + 云端并存展示，每条带来源标签；
 *     云端不可用时只请求并展示本地，监听云端状态变化自动刷新；
 *   · 新建时可选择保存到云端或本地；名单绑定按规则过滤并附带来源后缀；
 *   · 所有列表操作显式按条目 source 请求对应来源 API；
 *   · 非桌面环境不会进入本模块的管理流程（保持原网页云端行为）。
 * ========================================================================== */

import { DESKTOP } from './state.js';
import { escapeHtml, hideNotice, toast } from './ui.js';

  const MAX_SEAT_CHARTS_PER_USER = 50;

  let hooks = { openChart: null };

  /* ---------- DOM 引用（index.html 中的座位表管理视图与弹窗） ---------- */
  let managerEl = null;
  let bodyEl = null;
  let countEl = null;
  let modalEl = null;
  let modalPanel = null;

  let managerCharts = [];
  let managerLoadSeq = 0;
  let modalListsCache = { local: [], cloud: [] };
  let activeList = null;              // 本机当前激活的本地名单（用于新建默认选中）
  let modalContext = null;            // { mode: 'create', source } | { mode: 'edit', chartId, source }
  let listRefreshTimer = null;
  let cloudRefreshTimer = null;
  let integrationBound = false;

  /* ================================================================
   *  桌面环境初始化
   * ================================================================ */

  export async function awaitDesktopReady() {
    if (!DESKTOP) return '';
    try { await DESKTOP.ready; } catch (e) { /* 忽略 */ }
    // 等待首次云端可用性探测完成（最多等 3 秒，避免离线环境久等）
    if (DESKTOP.cloudReady && typeof DESKTOP.cloudReady.then === 'function') {
      try {
        await Promise.race([
          DESKTOP.cloudReady,
          new Promise(resolve => setTimeout(resolve, 3000))
        ]);
      } catch (e) { /* 忽略 */ }
    }
    try {
      if (typeof DESKTOP.getActiveSource === 'function') return DESKTOP.getActiveSource();
    } catch (e) { /* 忽略 */ }
    return cloudAvailable() ? 'cloud' : 'local';
  }

  export function desktopCloudAvailable() { return cloudAvailable(); }

  export function applyChartSource(source) {
    if (!DESKTOP) return '';
    const s = source === 'local' ? 'local' : 'cloud';
    try {
      if (typeof DESKTOP.setActiveSource === 'function') DESKTOP.setActiveSource(s);
    } catch (e) { /* 忽略 */ }
    return s;
  }

  function cloudAvailable() {
    if (!DESKTOP) return true;
    try {
      if (typeof DESKTOP.isCloudAvailable === 'function') return !!DESKTOP.isCloudAvailable();
    } catch (e) { /* 忽略 */ }
    return true;
  }

  function sourceLabel(source) {
    return source === 'local' ? '本地' : '云端';
  }

  function sourceBadge(source) {
    if (DESKTOP && typeof DESKTOP.sourceBadgeHtml === 'function') {
      return DESKTOP.sourceBadgeHtml(source === 'local' ? 'local' : 'cloud');
    }
    const s = source === 'local' ? 'local' : 'cloud';
    return '<span class="ec-source-badge ec-source-' + s + '">' + sourceLabel(s) + '</span>';
  }

  function jsonInit(method, body) {
    const init = { method: method || 'GET' };
    if (body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    return init;
  }

  // 显式来源请求：成功返回 data，失败抛出带 status / payload 的 Error
  async function sourceRequest(source, subpath, init) {
    if (!DESKTOP || typeof DESKTOP.fetchSourceJson !== 'function') {
      throw new Error('桌面适配层不可用');
    }
    const res = await DESKTOP.fetchSourceJson(source === 'local' ? 'local' : 'cloud', subpath, init);
    if (!res || !res.ok) {
      const err = new Error((res && res.error) || ('请求失败（' + ((res && res.status) || 0) + '）'));
      err.status = res ? res.status : 0;
      err.payload = res ? res.data : null;
      throw err;
    }
    return (res && res.data) || {};
  }

  /* ================================================================
   *  名单（统一名单：本地 + 云端）
   * ================================================================ */

  function normalizeUnifiedList(l) {
    if (!l) return null;
    const rawId = l.id !== undefined && l.id !== null ? l.id : l.list_id;
    const id = parseInt(rawId, 10) || 0;
    if (!id) return null;
    const rawCount = l.item_count !== undefined && l.item_count !== null
      ? l.item_count : (l.count !== undefined ? l.count : 0);
    return {
      id: id,
      name: l.name || '',
      item_count: Number(rawCount) || 0,
      source: l.source === 'local' ? 'local' : 'cloud'
    };
  }

  async function loadUnifiedLists(forSource) {
    if (!DESKTOP || typeof DESKTOP.getUnifiedLists !== 'function') return [];
    const source = forSource === 'cloud' ? 'cloud' : 'local';
    if (source === 'cloud' && !cloudAvailable()) return [];
    const opts = { forSource: source };
    if (source === 'local') opts.includeCloudForLocal = cloudAvailable();
    try {
      const lists = await DESKTOP.getUnifiedLists(opts);
      return (Array.isArray(lists) ? lists : [])
        .map(normalizeUnifiedList)
        .filter(Boolean);
    } catch (e) {
      return [];
    }
  }

  async function loadAllListsForModal() {
    const cloudAvail = cloudAvailable();
    const tasks = [
      loadUnifiedLists('local'),
      cloudAvail ? loadUnifiedLists('cloud') : Promise.resolve([])
    ];
    const results = await Promise.all(tasks);
    return { local: results[0] || [], cloud: results[1] || [] };
  }

  function listsForSource(source) {
    if (source === 'cloud') return modalListsCache.cloud || [];
    return modalListsCache.local || [];
  }

  function encodeBinding(entry) {
    if (!entry || entry.id === undefined || entry.id === null) return '';
    return (entry.source === 'local' ? 'local' : 'cloud') + ':' + entry.id;
  }

  function parseBinding(value) {
    const text = String(value == null ? '' : value);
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

  function findListEntry(lists, bindingValue) {
    const parsed = parseBinding(bindingValue);
    if (!parsed) return null;
    return (lists || []).find(l => l.source === parsed.source && l.id === parsed.id) || null;
  }

  function listOptionsHtml(lists, selectedValue, emptyText) {
    if (!lists || !lists.length) {
      return '<option value="">（' + escapeHtml(emptyText || '暂无可用的名单') + '）</option>';
    }
    return lists.map(l => {
      const value = encodeBinding(l);
      const suffix = sourceLabel(l.source);
      return '<option value="' + escAttr(value) + '"' + (value === selectedValue ? ' selected' : '') + '>'
        + escapeHtml(l.name) + '（' + (Number(l.item_count) || 0) + ' 人）· ' + suffix + '</option>';
    }).join('');
  }

  function buildListOptionsHtml(lists, selectedValue, emptyText, placeholderLabel) {
    let html = '';
    if (selectedValue && !(lists || []).some(l => encodeBinding(l) === selectedValue)) {
      html += '<option value="' + escAttr(selectedValue) + '" selected>'
        + escapeHtml(placeholderLabel || '当前绑定的名单') + '</option>';
    }
    html += listOptionsHtml(lists, selectedValue, emptyText);
    return html;
  }

  async function loadActiveList() {
    if (!DESKTOP || typeof DESKTOP.getActiveLocalList !== 'function') return null;
    try {
      const list = await DESKTOP.getActiveLocalList();
      if (list && list.id !== undefined) {
        activeList = Object.assign({}, list, { source: 'local' });
      }
    } catch (e) { /* 忽略：没有激活名单时仍可手动选择 */ }
    return activeList;
  }

  /* ================================================================
   *  管理视图初始化与事件
   * ================================================================ */

  export function initDesktopIntegration(nextHooks) {
    if (nextHooks) hooks = Object.assign({}, hooks, nextHooks);
    if (!DESKTOP || integrationBound) return;
    integrationBound = true;
    ensureRefs();

    const manageListsBtn = document.getElementById('dmManageListsBtn');
    if (manageListsBtn) manageListsBtn.addEventListener('click', openLocalListsManager);
    const refreshBtn = document.getElementById('dmRefreshBtn');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        modalListsCache = { local: [], cloud: [] };
        reloadManager();
      });
    }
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

    // 云端可用性变化：刷新合并列表（不可用时只显示本地）
    if (typeof DESKTOP.onCloudStatusChange === 'function') {
      DESKTOP.onCloudStatusChange(onCloudStatusChanged);
    } else {
      window.addEventListener('ec-cloud-status-changed', onCloudStatusChanged);
    }
  }

  function ensureRefs() {
    if (managerEl) return;
    managerEl = document.getElementById('dmView');
    bodyEl = document.getElementById('dmBody');
    countEl = document.getElementById('dmCount');
    modalEl = document.getElementById('dmModal');
    modalPanel = document.getElementById('dmModalPanel');
  }

  /* ================================================================
   *  统一管理视图：显示 / 隐藏 / 刷新
   * ================================================================ */

  export async function showManager() {
    if (!DESKTOP) return;
    ensureRefs();
    closeModal();
    if (managerEl) managerEl.hidden = false;
    document.body.classList.add('dm-active');
    hideNotice();
    await reloadManager();
  }

  export function hideManager() {
    ensureRefs();
    if (managerEl) managerEl.hidden = true;
    document.body.classList.remove('dm-active');
    closeModal();
  }

  export function isManagerVisible() {
    ensureRefs();
    return !!(managerEl && !managerEl.hidden);
  }

  async function loadMergedCharts() {
    if (!DESKTOP || typeof DESKTOP.fetchSourceJson !== 'function') {
      return { charts: [], error: '桌面适配层不可用', localError: '', cloudError: '' };
    }
    const localRes = await DESKTOP.fetchSourceJson('local', 'seat-charts');
    let cloudRes = null;
    // 云端不可用时跳过云端请求，只显示本地
    if (cloudAvailable()) {
      cloudRes = await DESKTOP.fetchSourceJson('cloud', 'seat-charts');
    }
    const localOk = !!(localRes && localRes.ok);
    const cloudOk = !!(cloudRes && cloudRes.ok);
    const localCharts = localOk && localRes.data && Array.isArray(localRes.data.seat_charts)
      ? localRes.data.seat_charts : [];
    const cloudCharts = cloudOk && cloudRes.data && Array.isArray(cloudRes.data.seat_charts)
      ? cloudRes.data.seat_charts : [];
    const charts = localCharts.map(c => Object.assign({}, c, { source: 'local' }))
      .concat(cloudCharts.map(c => Object.assign({}, c, { source: 'cloud' })));
    if (!localOk && !cloudOk) {
      const msg = (localRes && localRes.error) || (cloudRes && cloudRes.error) || '加载失败，请稍后重试';
      return { charts: [], error: msg, localError: (localRes && localRes.error) || '', cloudError: '' };
    }
    return {
      charts: charts,
      error: '',
      localError: localOk ? '' : ((localRes && localRes.error) || '本地座位表加载失败'),
      cloudError: cloudRes && !cloudOk ? ((cloudRes && cloudRes.error) || '云端座位表加载失败') : ''
    };
  }

  async function reloadManager() {
    ensureRefs();
    const seq = ++managerLoadSeq;
    if (countEl) countEl.textContent = '';
    if (bodyEl && managerEl && !managerEl.hidden) {
      bodyEl.innerHTML = '<div class="dm-state"><div class="spinner"></div><p>加载座位表…</p></div>';
    }
    const result = await loadMergedCharts();
    if (seq !== managerLoadSeq) return;
    if (result.error) {
      renderManagerError(result.error);
      return;
    }
    managerCharts = result.charts;
    renderManager();
  }

  /* ================================================================
   *  管理视图：渲染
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
    const localCount = managerCharts.filter(c => c.source === 'local').length;
    const cloudCount = managerCharts.filter(c => c.source === 'cloud').length;
    if (countEl) {
      countEl.textContent = '共 ' + managerCharts.length + ' 个座位表'
        + (managerCharts.length ? '（本地 ' + localCount + ' · 云端 ' + cloudCount + '）' : '');
    }
    if (!managerCharts.length) {
      bodyEl.innerHTML = '<div class="dm-empty">'
        + '<div class="dm-empty-icon">'
        + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">'
        + '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/><path d="M8 14h3"/><path d="M13 14h3"/><path d="M8 17h3"/>'
        + '</svg></div>'
        + '<h3>暂无座位表</h3>'
        + '<p>新建座位表时可选择保存到云端或本地：云端数据随账号同步，本地数据保存在本机；'
        + (cloudAvailable() ? '' : '云端当前不可用，仅可使用本地。')
        + '</p>'
        + '<div class="dm-empty-actions">'
        + '<button type="button" class="rb-btn" data-act="manage-lists">管理本地名单</button>'
        + '<button type="button" class="rb-btn primary big" data-act="create"><span class="rb-txt">新建座位表</span></button>'
        + '</div>'
        + '</div>';
      return;
    }

    let html = '<div class="dm-tip-line">'
      + (cloudAvailable()
        ? '本地与云端的座位表都会显示在这里；本地数据保存在本机，云端数据与账号同步。'
        : '云端当前不可用，仅显示本地座位表；云端恢复后会自动刷新。')
      + '</div>';
    html += '<div class="dm-grid">';
    managerCharts.forEach((c, index) => {
      const id = parseInt(c.chart_id, 10) || 0;
      const src = c.source === 'local' ? 'local' : 'cloud';
      const st = chartStatus(c);
      const listName = c.list_name || '（名单已失效）';
      const arranged = c.arranged_at ? formatTime(c.arranged_at) : '尚未排座';
      const allowEmpty = c.allow_empty !== false;
      html += '<div class="dm-card" style="animation-delay:' + (index * 0.04) + 's">'
        + '<div class="dm-card-title">'
        +   '<span class="dm-card-name">' + escapeHtml(c.name || '未命名座位表') + '</span>'
        +   sourceBadge(src)
        + '</div>'
        + '<div class="dm-card-meta">'
        +   '<span title="该座位表绑定的名单">名单：<b>' + escapeHtml(listName) + '</b>（' + (Number(c.list_item_count) || 0) + ' 人）</span>'
        +   '<span title="最近一次排座时间">最近排座：<b>' + escapeHtml(arranged) + '</b></span>'
        +   '<span class="dm-status ' + st.cls + '">' + escapeHtml(st.text) + '</span>'
        + '</div>'
        + '<div class="dm-card-tools">'
        +   '<button type="button" class="dm-allow' + (allowEmpty ? ' on' : '') + '" data-act="allow" data-id="' + id + '" data-source="' + src + '"'
        +     ' title="点击切换：座位数是否允许多于名单人数">' + (allowEmpty ? '允许空座' : '仅满座') + '</button>'
        + '</div>'
        + '<div class="dm-card-actions">'
        +   '<button type="button" class="rb-btn primary dm-btn" data-act="edit" data-id="' + id + '" data-source="' + src + '" title="进入易排座设定座位格局与小组">编辑格局</button>'
        +   '<button type="button" class="rb-btn dm-btn" data-act="arrange" data-id="' + id + '" data-source="' + src + '" title="进入易排座排座位">排座位</button>'
        + '</div>'
        + '<div class="dm-card-actions">'
        +   '<button type="button" class="rb-btn dm-btn" data-act="info" data-id="' + id + '" data-source="' + src + '" title="修改名称、换绑名单或切换允许空座">改名 / 换绑名单</button>'
        +   '<button type="button" class="rb-btn dm-btn dm-danger" data-act="delete" data-id="' + id + '" data-source="' + src + '">删除</button>'
        + '</div>'
        + '</div>';
    });
    html += '</div>';
    bodyEl.innerHTML = html;
  }

  /* ================================================================
   *  管理视图：操作
   * ================================================================ */

  function findChart(chartId, source) {
    return managerCharts.find(x => Number(x.chart_id) === Number(chartId)
      && (!source || x.source === source)) || null;
  }

  async function onManagerBodyClick(e) {
    const btn = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
    if (!btn || btn.disabled) return;
    const act = btn.getAttribute('data-act');
    if (act === 'create') { openCreateModal(); return; }
    if (act === 'retry') { modalListsCache = { local: [], cloud: [] }; await reloadManager(); return; }
    if (act === 'manage-lists') { openLocalListsManager(); return; }
    const id = parseInt(btn.getAttribute('data-id') || '0', 10) || 0;
    const source = btn.getAttribute('data-source') === 'local' ? 'local' : 'cloud';
    if (!id) return;
    if (act === 'edit') { openChartFromManager(id, true, source); return; }
    if (act === 'arrange') { openChartFromManager(id, false, source); return; }
    if (act === 'info') { openEditModal(id, source); return; }
    if (act === 'delete') { await deleteChart(id, source, btn); return; }
    if (act === 'allow') { await toggleAllowEmpty(id, source, btn); return; }
  }

  function openChartFromManager(chartId, edit, source) {
    hideManager();
    if (hooks && typeof hooks.openChart === 'function') {
      return hooks.openChart(chartId, !!edit, source === 'local' ? 'local' : 'cloud');
    }
    return null;
  }

  function openLocalListsManager() {
    if (!DESKTOP) return;
    try {
      if (typeof DESKTOP.openLocalLists === 'function') DESKTOP.openLocalLists();
    } catch (e) { /* 忽略 */ }
  }

  async function deleteChart(chartId, source, btn) {
    const c = findChart(chartId, source);
    if (!c) return;
    const ok = window.confirm('确定要删除' + sourceLabel(c.source) + '座位表「' + (c.name || '') + '」吗？\n'
      + '它的座位格局与排座结果会一并删除，绑定的名单不受影响。');
    if (!ok) return;
    if (btn) btn.disabled = true;
    try {
      await sourceRequest(c.source, 'seat-charts/' + chartId, { method: 'DELETE' });
      toast('已删除座位表「' + (c.name || '') + '」');
      await reloadManager();
    } catch (err) {
      toast(err.message || '删除失败', true);
      if (btn) btn.disabled = false;
    }
  }

  async function toggleAllowEmpty(chartId, source, btn) {
    const c = findChart(chartId, source);
    if (!c || (btn && btn.disabled)) return;
    const next = !(c.allow_empty !== false);
    if (btn) btn.disabled = true;
    try {
      const data = await sourceRequest(c.source, 'seat-charts/' + chartId,
        jsonInit('PUT', { allow_empty: next }));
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

  function normalizeCreateSource(source) {
    if (!cloudAvailable()) return 'local';
    return source === 'local' ? 'local' : 'cloud';
  }

  function createListsForSource(source) {
    return listsForSource(source);
  }

  function readCreateDraft() {
    if (!modalPanel) return null;
    const nameEl = modalPanel.querySelector('#dmNameInput');
    const listEl = modalPanel.querySelector('#dmListSelect');
    const allowEl = modalPanel.querySelector('#dmAllowEmpty');
    const sourceEl = modalPanel.querySelector('#dmSourceSelect');
    return {
      name: nameEl ? nameEl.value : '',
      listValue: listEl ? listEl.value : '',
      allowEmpty: allowEl ? allowEl.checked : true,
      source: sourceEl ? normalizeCreateSource(sourceEl.value) : normalizeCreateSource('')
    };
  }

  async function openCreateModal() {
    const cloudAvail = cloudAvailable();
    const result = await loadAllListsForModal();
    modalListsCache = result;
    await loadActiveList();
    const defaultSource = cloudAvail ? 'cloud' : 'local';
    modalContext = { mode: 'create', source: defaultSource };
    renderCreateModal({ source: defaultSource });
  }

  function renderCreateModal(draft) {
    const d = draft || null;
    const source = normalizeCreateSource(d ? d.source : (cloudAvailable() ? 'cloud' : 'local'));
    if (modalContext && modalContext.mode === 'create') modalContext.source = source;
    const lists = createListsForSource(source);
    const cloudAvail = cloudAvailable();

    let selectedValue = '';
    if (d && d.listValue && findListEntry(lists, d.listValue)) {
      selectedValue = d.listValue;
    } else if (source === 'local' && activeList && activeList.id
        && lists.some(l => l.source === 'local' && l.id === Number(activeList.id))) {
      selectedValue = encodeBinding({ source: 'local', id: Number(activeList.id) });
    } else if (lists.length) {
      selectedValue = encodeBinding(lists[0]);
    }

    const allowChecked = d ? !!d.allowEmpty : true;
    const listLabel = source === 'cloud' ? '使用的云名单' : '使用的名单';
    const sourceOptions = '<option value="cloud"' + (source === 'cloud' ? ' selected' : '')
      + (cloudAvail ? '' : ' disabled') + '>云端' + (cloudAvail ? '' : '（当前不可用）') + '</option>'
      + '<option value="local"' + (source === 'local' ? ' selected' : '') + '>本地</option>';

    const html = modalHeader('新建座位表')
      + '<form id="dmForm" class="dm-form" autocomplete="off">'
      + '<label class="dm-label" for="dmNameInput">座位表名称</label>'
      + '<input type="text" id="dmNameInput" class="dm-input" maxlength="30" placeholder="如：三年二班 · 期中座位" value="' + escAttr(d ? d.name : '') + '">'
      + '<label class="dm-label" for="dmSourceSelect">保存到</label>'
      + '<select id="dmSourceSelect" class="dm-input">' + sourceOptions + '</select>'
      + '<label class="dm-label" for="dmListSelect">' + listLabel + '</label>'
      + '<select id="dmListSelect" class="dm-input">'
      +   listOptionsHtml(lists, selectedValue, source === 'cloud' ? '暂无云名单' : '暂无本地名单')
      + '</select>'
      + '<label class="dm-check" for="dmAllowEmpty">'
      +   '<input type="checkbox" id="dmAllowEmpty"' + (allowChecked ? ' checked' : '') + '>'
      +   '<span>允许空座<em>座位数可以多于名单人数，多出来的座位留空；关掉则必须正好排满</em></span>'
      + '</label>'
      + '<div class="dm-note" id="dmNote"></div>'
      + '<div class="dm-note dm-error" id="dmError"></div>'
      + '<div class="dm-modal-foot">'
      +   (source === 'local' ? '<button type="button" class="rb-btn" id="dmOpenListsBtn">管理本地名单</button>' : '')
      +   '<span class="dm-foot-spacer"></span>'
      +   '<button type="button" class="rb-btn" data-modal-close>取消</button>'
      +   '<button type="submit" class="rb-btn primary" id="dmSubmitBtn">创建</button>'
      + '</div>'
      + '</form>';
    openModal(html);

    const form = modalPanel.querySelector('#dmForm');
    const sourceSel = modalPanel.querySelector('#dmSourceSelect');
    const listSel = modalPanel.querySelector('#dmListSelect');
    const allowBox = modalPanel.querySelector('#dmAllowEmpty');
    if (sourceSel) {
      sourceSel.addEventListener('change', () => {
        renderCreateModal({
          name: modalPanel.querySelector('#dmNameInput') ? modalPanel.querySelector('#dmNameInput').value : '',
          allowEmpty: allowBox ? !!allowBox.checked : true,
          source: sourceSel.value,
          listValue: ''
        });
      });
    }
    if (listSel) listSel.addEventListener('change', updateCreateNote);
    if (allowBox) allowBox.addEventListener('change', updateCreateNote);
    const openLists = modalPanel.querySelector('#dmOpenListsBtn');
    if (openLists) openLists.addEventListener('click', openLocalListsManager);
    if (form) form.addEventListener('submit', onCreateSubmit);
    updateCreateNote();
  }

  function getSelectedCreateList() {
    if (!modalPanel) return null;
    const sourceSel = modalPanel.querySelector('#dmSourceSelect');
    const listSel = modalPanel.querySelector('#dmListSelect');
    const source = normalizeCreateSource(sourceSel ? sourceSel.value : '');
    const lists = createListsForSource(source);
    const entry = findListEntry(lists, listSel ? listSel.value : '');
    return { source: source, entry: entry, listValue: listSel ? listSel.value : '' };
  }

  function updateCreateNote() {
    if (!modalPanel) return;
    const note = modalPanel.querySelector('#dmNote');
    const submit = modalPanel.querySelector('#dmSubmitBtn');
    const allowBox = modalPanel.querySelector('#dmAllowEmpty');
    if (!note || !submit) return;
    const sel = getSelectedCreateList();
    const source = sel.source;
    const list = sel.entry;
    note.classList.remove('warn');
    if (source === 'cloud' && !cloudAvailable()) {
      note.textContent = '云端当前不可用，请选择「保存到：本地」。';
      note.classList.add('warn');
      submit.disabled = true;
      return;
    }
    if (!list) {
      note.textContent = source === 'cloud'
        ? '还没有可用的云端名单，请先登录云端账号或到管理控制台创建云名单。'
        : '还没有可用的名单，请先创建名单并添加学生，或点击「管理本地名单」。';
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
    const tip = allow
      ? '该名单共 ' + list.item_count + ' 人：至少摆放 ' + list.item_count + ' 个座位即可保存，多出来的座位算空座。'
      : '该名单共 ' + list.item_count + ' 人：设定格局时必须摆放正好 ' + list.item_count + ' 个座位才能保存。';
    let snapTip = '';
    if (source === 'local' && list.source === 'cloud') {
      snapTip = '将先把这份云名单快照成本地名单，再创建本地座位表。';
    }
    note.textContent = (snapTip ? snapTip + ' ' : '') + tip;
    submit.disabled = false;
  }

  async function onCreateSubmit(e) {
    e.preventDefault();
    if (!modalPanel) return;
    const nameEl = modalPanel.querySelector('#dmNameInput');
    const allowEl = modalPanel.querySelector('#dmAllowEmpty');
    const submit = modalPanel.querySelector('#dmSubmitBtn');
    if (submit && submit.disabled) return;
    const name = (nameEl ? nameEl.value : '').trim();
    if (!name) { setModalError('请输入座位表名称'); return; }
    const sel = getSelectedCreateList();
    const source = sel.source;
    if (source === 'cloud' && !cloudAvailable()) {
      setModalError('云端当前不可用，请选择保存到本地');
      return;
    }
    if (!sel.entry) { setModalError('请选择要使用的名单'); return; }
    if (source === 'cloud' && sel.entry.source === 'local') {
      setModalError('云端座位表不能绑定本地名单');
      return;
    }
    if ((sel.entry.item_count || 0) === 0) {
      setModalError('该名单还没有学生，请先往名单里添加学生再创建座位表。');
      return;
    }
    if (managerCharts.filter(c => c.source === source).length >= MAX_SEAT_CHARTS_PER_USER) {
      setModalError('该来源的座位表数量已达上限 (' + MAX_SEAT_CHARTS_PER_USER + ')');
      return;
    }
    const allowEmpty = allowEl ? !!allowEl.checked : true;
    setModalError('');
    if (submit) { submit.disabled = true; submit.textContent = '创建中…'; }
    try {
      const resolvedListId = await DESKTOP.resolveListBinding(source, sel.entry);
      const data = await sourceRequest(source, 'seat-charts',
        jsonInit('POST', { name: name, list_id: resolvedListId, allow_empty: allowEmpty }));
      const created = data && data.seat_chart ? data.seat_chart : null;
      const createdId = created ? (parseInt(created.chart_id, 10) || 0) : 0;
      if (modalContext && modalContext.mode === 'create') modalContext.source = source;
      closeModal();
      modalListsCache = { local: [], cloud: [] };
      await reloadManager();
      toast('座位表「' + name + '」已创建到' + sourceLabel(source));
      if (window.confirm('座位表「' + name + '」已创建。\n是否现在去设定座位格局？')) {
        if (createdId) openChartFromManager(createdId, true, source);
      }
    } catch (err) {
      if (submit) { submit.disabled = false; submit.textContent = '创建'; }
      setModalError(err.message || '创建失败');
    }
  }

  async function openEditModal(chartId, source) {
    const c = findChart(chartId, source);
    if (!c) { closeModal(); return; }
    const src = c.source === 'local' ? 'local' : 'cloud';
    modalContext = { mode: 'edit', chartId: chartId, source: src };
    if (src === 'cloud' && !cloudAvailable()) {
      modalListsCache.cloud = [];
    } else {
      modalListsCache[src] = await loadUnifiedLists(src);
    }
    if (!modalContext || modalContext.mode !== 'edit'
        || Number(modalContext.chartId) !== Number(chartId)) return;
    renderEditModal(chartId, src, null);
  }

  function renderEditModal(chartId, source, draft) {
    const c = findChart(chartId, source);
    if (!c) { closeModal(); return; }
    const src = c.source === 'local' ? 'local' : 'cloud';
    if (modalContext && modalContext.mode === 'edit') modalContext.source = src;
    const lists = listsForSource(src);
    const nameVal = draft ? draft.name : (c.name || '');
    const origListId = parseInt(c.list_id, 10) || 0;
    const origValue = origListId ? encodeBinding({ source: src, id: origListId }) : '';
    const selectedValue = draft ? draft.listValue : origValue;
    const allowChecked = draft ? !!draft.allowEmpty : (c.allow_empty !== false);
    const placeholderLabel = (c.list_name || ('名单 #' + origListId))
      + '（' + (Number(c.list_item_count) || 0) + ' 人）· ' + sourceLabel(src);
    const optsHtml = buildListOptionsHtml(lists, selectedValue,
      src === 'cloud' ? '暂无云名单' : '暂无本地名单', placeholderLabel);
    const listLabel = src === 'cloud' ? '绑定的云名单' : '绑定的名单';
    const listNote = src === 'cloud'
      ? '云端座位表只能绑定云名单。换绑后这张座位表改用另一份名单：人数不能超过现有座位数（坐不下会被拒绝），排座结果里不在新名单上的同学会被清掉，格局不变。'
      : '本地座位表可绑定本地名单或云名单（选择云名单时会先快照为本地名单）。换绑后这张座位表改用另一份名单：人数不能超过现有座位数（坐不下会被拒绝），排座结果里不在新名单上的同学会被清掉，格局不变。';

    const html = modalHeader('编辑座位表（' + sourceLabel(src) + '）')
      + '<form id="dmForm" class="dm-form" autocomplete="off">'
      + '<label class="dm-label" for="dmNameInput">座位表名称</label>'
      + '<input type="text" id="dmNameInput" class="dm-input" maxlength="30" value="' + escAttr(nameVal) + '">'
      + '<label class="dm-label" for="dmListSelect">' + listLabel + '</label>'
      + '<select id="dmListSelect" class="dm-input">' + optsHtml + '</select>'
      + '<div class="dm-note">' + listNote + '</div>'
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

  function readEditDraft() {
    if (!modalPanel) return null;
    const nameEl = modalPanel.querySelector('#dmNameInput');
    const listEl = modalPanel.querySelector('#dmListSelect');
    const allowEl = modalPanel.querySelector('#dmAllowEmpty');
    return {
      name: nameEl ? nameEl.value : '',
      listValue: listEl ? listEl.value : '',
      allowEmpty: allowEl ? allowEl.checked : true
    };
  }

  async function onEditSubmit(e) {
    e.preventDefault();
    if (!modalPanel || !modalContext) return;
    const chartId = modalContext.chartId;
    const source = modalContext.source === 'local' ? 'local' : 'cloud';
    const c = findChart(chartId, source);
    if (!c) { closeModal(); return; }
    const nameEl = modalPanel.querySelector('#dmNameInput');
    const listEl = modalPanel.querySelector('#dmListSelect');
    const allowEl = modalPanel.querySelector('#dmAllowEmpty');
    const submit = modalPanel.querySelector('#dmSubmitBtn');
    const name = (nameEl ? nameEl.value : '').trim();
    if (!name) { setModalError('请输入座位表名称'); return; }

    const lists = listsForSource(source);
    const origListId = parseInt(c.list_id, 10) || 0;
    const origValue = origListId ? encodeBinding({ source: source, id: origListId }) : '';
    const selectedValue = listEl ? listEl.value : origValue;
    let entry = findListEntry(lists, selectedValue);
    if (!entry && selectedValue && selectedValue === origValue) {
      // 当前绑定的名单不在列表里（例如已被删除）时保留原绑定，避免静默改绑
      entry = { source: source, id: origListId, name: c.list_name || '', item_count: Number(c.list_item_count) || 0 };
    }
    if (!entry) { setModalError('请选择要绑定的名单'); return; }
    if (source === 'cloud' && entry.source === 'local') {
      setModalError('云端座位表不能绑定本地名单');
      return;
    }

    const origName = String(c.name || '').trim();
    const origAllow = c.allow_empty !== false;
    const allowEmpty = allowEl ? !!allowEl.checked : origAllow;
    const changedName = name !== origName;
    const changedAllow = allowEmpty !== origAllow;

    setModalError('');
    if (submit) { submit.disabled = true; submit.textContent = '保存中…'; }

    let resolvedListId = origListId;
    let changedList = false;
    try {
      // 解析名单绑定（本地表选云名单时会先快照成本地名单）
      if (entry.source !== source || entry.id !== origListId) {
        resolvedListId = await DESKTOP.resolveListBinding(source, entry);
      }
      changedList = Number(resolvedListId) !== Number(origListId);
      if (!changedName && !changedList && !changedAllow) {
        closeModal();
        return;
      }

      let allowWarn = '';
      // 按控制台同样的字段逐个 PUT，确保每项校验错误都能单独反馈
      if (changedName) {
        await sourceRequest(source, 'seat-charts/' + c.chart_id, jsonInit('PUT', { name: name }));
      }
      if (changedList) {
        await sourceRequest(source, 'seat-charts/' + c.chart_id,
          jsonInit('PUT', { list_id: resolvedListId }));
      }
      if (changedAllow) {
        const data = await sourceRequest(source, 'seat-charts/' + c.chart_id,
          jsonInit('PUT', { allow_empty: allowEmpty }));
        if (!allowEmpty && data && data.layout_matches_list === false) {
          allowWarn = '已改为「仅满座」。当前格局有 ' + (data.seat_count || 0)
            + ' 个座位、名单 ' + (data.list_item_count || 0) + ' 人，'
            + '需要把多出来的座位删掉（或重新开启「允许空座」）才能保存格局。';
        }
      }
      closeModal();
      modalListsCache = { local: [], cloud: [] };
      await reloadManager();
      toast('已保存座位表修改');
      if (allowWarn) window.alert(allowWarn);
    } catch (err) {
      // 中途某项失败时，前面的修改可能已写入，重新拉取合并列表再提示
      modalListsCache = { local: [], cloud: [] };
      try { await reloadManager(); } catch (e2) { /* 忽略 */ }
      if (submit) { submit.disabled = false; submit.textContent = '保存'; }
      setModalError(err.message || '保存失败');
    }
  }

  /* ================================================================
   *  本地名单 / 云端状态变化：刷新名单与合并列表
   * ================================================================ */

  function onLocalListEvent(payload) {
    const list = payload && payload.detail ? payload.detail : payload;
    if (list && list.id !== undefined) {
      activeList = Object.assign({ source: 'local' }, list, { source: 'local' });
    }
    if (listRefreshTimer) clearTimeout(listRefreshTimer);
    listRefreshTimer = setTimeout(async () => {
      listRefreshTimer = null;
      if (!DESKTOP) return;
      await loadActiveList();
      modalListsCache = await loadAllListsForModal();
      if (modalEl && !modalEl.hidden && modalContext && modalPanel) {
        if (modalContext.mode === 'create') {
          const draft = readCreateDraft();
          if (draft) renderCreateModal(draft);
        } else if (modalContext.mode === 'edit') {
          const draft = readEditDraft();
          if (draft) renderEditModal(modalContext.chartId, modalContext.source, draft);
        }
      }
      if (isManagerVisible()) await reloadManager();
    }, 80);
  }

  function onCloudStatusChanged() {
    if (cloudRefreshTimer) clearTimeout(cloudRefreshTimer);
    cloudRefreshTimer = setTimeout(async () => {
      cloudRefreshTimer = null;
      if (!DESKTOP) return;
      modalListsCache = { local: [], cloud: [] };
      if (modalEl && !modalEl.hidden && modalContext && modalPanel && modalContext.mode === 'create') {
        const draft = readCreateDraft();
        const cache = await loadAllListsForModal();
        modalListsCache = cache;
        if (modalEl && !modalEl.hidden && modalContext && modalContext.mode === 'create') {
          if (draft) {
            renderCreateModal({
              name: draft.name,
              allowEmpty: draft.allowEmpty,
              source: normalizeCreateSource(draft.source),
              listValue: draft.listValue
            });
          } else {
            renderCreateModal(null);
          }
        }
      }
      if (isManagerVisible()) await reloadManager();
    }, 120);
  }
