// 易积分 · 入口
import { state } from './state.js';
import { apiGet, CONSOLE_URL } from './api.js';
import { initCards, renderCards, setBatchMode, getSelectedItemIds, syncSortUI } from './cards.js';
import { initModal, openModal } from './modal.js';
import { initOverview, renderOverview } from './overview.js';
import { initLedger, renderLedger } from './ledger.js';
import { connectWS, disconnectWS } from './sync.js';
import { toast, showLoading, hideLoading } from './ui.js';

const $ = (id) => document.getElementById(id);

/* 小组分类绑定的唯一键（kind + id）：变了才需要重新拉一次分组成员 */
function bindingKey(table) {
  if (!table) return '';
  const kind = table.group_package_kind;
  const id = table.group_package_id;
  return kind && id ? kind + ':' + id : '';
}

/* 拉取绑定的小组包成员。手动包走 /group-packages/<id>，
   座位表自动包走 /group-packages/auto/<chart_id>，两者返回结构一致。
   拉不到（无权限 / 包被删 / 网络抖动）一律降级为空分组：
   分组视图自动退回名字排序，不影响加减分本身。 */
async function loadGroups() {
  const t = state.table;
  if (!t || !t.group_package_kind || !t.group_package_id) { state.groups = []; return; }
  const path = t.group_package_kind === 'auto'
    ? '/easycore/api/group-packages/auto/' + t.group_package_id
    : '/easycore/api/group-packages/' + t.group_package_id;
  try {
    const data = await apiGet(path);
    state.groups = (data.groups || []).map(g => ({
      name: g.name || '',
      members: (g.members || []).map(m => (m && m.name) || '').filter(Boolean),
    }));
  } catch (e) {
    state.groups = [];
  }
}

/* forceGroups：显式刷新（打开表 / 点刷新）时强制重拉分组成员 ——
   老师可能刚在 EasyCore 里调过小组，键没变也要拿到最新的组。 */
async function applyTable(table, forceGroups) {
  const prevKey = bindingKey(state.table);
  state.table = table;
  state.balances = table.balances || [];
  state.directOffset = table.offset_mode === 'direct';
  paintTableHint();
  if (forceGroups || bindingKey(table) !== prevKey) await loadGroups();
  syncSortUI();
  // 抵消模式决定总览的版式（两榜 / 总分榜）。首屏有可能在表配置回来之前就切到总览，
  // 拿不到 offset_mode 就会画错版式，所以配置到位后若正停在总览页就重画一次。
  // 顺带：另一台设备加分时，停在这两个页面上的设备也要跟着更新。
  const ov = $('overview-panel');
  if (ov && ov.classList.contains('active')) renderOverview();
  const lg = $('ledger-panel');
  if (lg && lg.classList.contains('active')) renderLedger();
}

function paintTableHint() {
  const hint = $('tableHint');
  if (!hint) return;
  const t = state.table;
  hint.textContent = t ? (t.name || '') + ' · ' + state.balances.length + ' 人' : '';
  hint.classList.remove('bad');
}

/* 实时同步断开 / 恢复：借用顶栏 hint 显示状态，恢复后由 paintTableHint 复原 */
function paintSyncState(online) {
  if (online) { paintTableHint(); return; }
  const hint = $('tableHint');
  if (!hint) return;
  hint.textContent = '实时同步已断开 · 重连中…';
  hint.classList.add('bad');
}

/* 其它设备改了积分表列表 / 删掉了当前这张表 */
function onTablesChanged(msg) {
  if (msg && msg.type === 'table_deleted' && Number(msg.table_id) === state.tableId) {
    // 当前表已被别的设备删除，继续留着只会满屏 404，直接退回控制台
    disconnectWS();
    toast('该积分表已被其他设备删除', true);
    setTimeout(() => { window.location.href = CONSOLE_URL; }, 1200);
    return;
  }
  loadTableList();
}

async function refresh() {
  try {
    const data = await apiGet('/easycore/api/score/tables/' + state.tableId);
    await applyTable(data.table, true);
    renderCards();
    await loadTableList();
  } catch (e) { /* 静默 */ }
}

async function loadTable() {
  showLoading('加载中…');
  try {
    const data = await apiGet('/easycore/api/score/tables/' + state.tableId);
    await applyTable(data.table, true);
    renderCards();
    await loadTableList();
  } catch (e) {
    toast(e.message, true);
  } finally {
    hideLoading();
  }
}

async function loadTableList() {
  try {
    const data = await apiGet('/easycore/api/score/tables');
    const active = data.tables || [];
    const sel = $('scoreSelect');
    sel.innerHTML = '';
    active.forEach(t => {
      const opt = document.createElement('option');
      opt.value = String(t.id);
      opt.textContent = t.name;
      sel.appendChild(opt);
    });
    sel.value = String(state.tableId);
    sel.style.display = active.length > 1 ? '' : 'none';
    $('reloadBtn').style.display = '';
  } catch (e) { /* 静默 */ }
}

function switchTab(tab) {
  state.activeTab = tab;
  const map = { overview: 'tabOverview', operate: 'tabOperate', ledger: 'tabLedger' };
  document.querySelectorAll('.rb-tab').forEach(b => {
    b.classList.toggle('active', b.id === map[tab]);
  });
  document.querySelectorAll('.view-panel').forEach(p => p.classList.remove('active'));
  $(tab + '-panel').classList.add('active');
  let hasGroup = false;
  document.querySelectorAll('#ribbon [data-tab-group]').forEach(g => {
    const on = g.dataset.tabGroup === tab;
    g.style.display = on ? '' : 'none';
    if (on) hasGroup = true;
  });
  // 该选项卡没有功能组时收起功能区，避免一条空白带把内容往下压
  $('ribbon').classList.toggle('rb-no-groups', !hasGroup);
  if (tab === 'overview') renderOverview();
  else if (tab === 'ledger') renderLedger();
}

function boot() {
  const params = new URLSearchParams(location.search);
  state.tableId = parseInt(params.get('score_id'), 10);
  if (!state.tableId) {
    // 未携带积分表参数：直接跳转到 EasyCore 的「积分表」页
    window.location.replace(CONSOLE_URL);
    return;
  }

  initCards({
    cardsContainer: $('cardsContainer'),
    alphaIndex: $('alphaIndex'),
    searchInput: $('searchInput'),
    operateBody: $('operateBody'),
    sortSwitch: $('sortSwitch'),
  });
  initModal({
    overlay: $('scoreModal'),
    modalTitle: $('modalTitle'),
    kindAdd: $('kindAdd'),
    kindDeduct: $('kindDeduct'),
    valInput: $('valInput'),
    valMinus: $('valMinus'),
    valPlus: $('valPlus'),
    quickBtns: $('quickBtns'),
    reasonInput: $('reasonInput'),
    reasonHistory: $('reasonHistory'),
    modalCancel: $('modalCancel'),
    modalSave: $('modalSave'),
    modalClose: $('modalClose'),
  }, refresh);
  initOverview({
    ovFilter: $('ovFilter'),
    ovCards: $('ovCards'),
    ovTableWrap: $('ovTableWrap'),
    ovFrom: $('ovFrom'),
    ovTo: $('ovTo'),
  });
  // 撤回历史记录后服务端回传权威余额：直接落进 state 并重画卡片，
  // applyTable 发现历史页处于激活态时会顺手重新拉一次流水（含「已撤回」标记）。
  initLedger({
    ledgerList: $('ledgerList'),
    searchInput: $('ledgerSearch'),
    searchClear: $('ledgerSearchClear'),
    ledgerHint: $('ledgerHint'),
    onChanged: (table) => { applyTable(table).then(renderCards); },
  });

  // tab 切换
  $('tabOverview').addEventListener('click', () => switchTab('overview'));
  $('tabOperate').addEventListener('click', () => switchTab('operate'));
  $('tabLedger').addEventListener('click', () => switchTab('ledger'));

  // 返回控制台
  $('backBtn').addEventListener('click', () => { window.location.href = CONSOLE_URL; });
  $('reloadBtn').addEventListener('click', () => loadTable());
  $('scoreSelect').addEventListener('change', () => {
    const id = parseInt($('scoreSelect').value, 10);
    if (id && id !== state.tableId) {
      state.tableId = id;
      history.replaceState(null, '', '?score_id=' + id);
      loadTable();
    }
  });

  // 批量操作
  $('batchBtn').addEventListener('click', () => {
    setBatchMode(true);
    $('batchToast').classList.add('show');
  });
  $('btCancel').addEventListener('click', () => {
    setBatchMode(false);
    $('batchToast').classList.remove('show');
  });
  $('btConfirm').addEventListener('click', () => {
    const ids = getSelectedItemIds();
    if (!ids.length) { toast('请先选择要操作的学生', true); return; }
    const items = state.balances.filter(b => ids.includes(b.item_id));
    setBatchMode(false);
    $('batchToast').classList.remove('show');
    openModal(items);
  });

  loadTable().then(() => {
    connectWS({
      onState: (table) => { applyTable(table).then(renderCards); },
      onTables: onTablesChanged,
      onStatus: paintSyncState,
    });
  });
}

boot();
